"""Puts the storage port of this Proxmox host back when its network chip falls off the PCIe bus.

The storage port (nic1, an Intel I226-V) once lost its PCIe link to the CPU: the kernel
logged "PCIe link lost, device now detached" and every iSCSI disk of the cluster stalled
until the chip was removed and rescanned by hand. This script does that by itself. It runs
from a systemd timer every 15 seconds, uses only python3 (standard library) plus `ip`,
`journalctl` and `ethtool`, and changes the host only through sysfs and `ip link`.

    storage-guard.py --nic NIC --bridge BRIDGE run [URL]   one cycle; POST the metrics to a
                                                            VictoriaMetrics /api/v1/import/prometheus
                                                            URL, or print them without one
    storage-guard.py --nic NIC --bridge BRIDGE status      JSON: guard state, power saving, driver
    storage-guard.py --nic NIC --bridge BRIDGE power       report, then turn off, the power saving
    storage-guard.py --nic NIC --bridge BRIDGE reset       forget the halt and the failed tries
    storage-guard.py --nic NIC --bridge BRIDGE reset --forget-identity   also relearn the chip

It acts only on proof that the chip is gone: its PCI config space reads all ones, or the
kernel logged "PCIe link lost" for its address (each journal record is read once, by
cursor). A repair that is interrupted or only half done is finished from the fault it
persisted before its first write, never from a missing device alone. No carrier and a slow
link are reported and never repaired, because a pulled cable is not a lost chip.

The chip's address and its parent port are never written down here. They are read from the
NIC while it is healthy (config space readable, driver bound, NIC in the bridge, vendor
and device id the I226-V's) and kept in the state directory, with the PCI bus below the
parent port: the repair rescans that bus only, and the whole bus when the chip is still
missing. Anything that does
not match what was learned halts the guard instead of guessing, and so does a damaged state
file. After three failed tries it also halts, until `reset`.
"""

from __future__ import annotations

import argparse
import fcntl
import copy
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.request

# The only chip this guard repairs. A different id on the NIC means the wrong NIC was named.
CHIP_ID = ("0x8086", "0x125c")  # Intel I226-V
BDF = re.compile(r"^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$")
MAX_TRIES = 3
# The kernel line igc writes when it reads all ones from the chip: "igc <address> <nic>: <payload>".
LOG_MARK = "PCIe link lost"
LOG_PAYLOAD = "PCIe link lost, device now detached"
# Seconds one repair attempt may take in all, measured on the monotonic clock, and the most
# each wait inside it may take. The service's TimeoutStartSec must stay above the budget.
REPAIR_BUDGET = 40  # plus up to 15 s of timer wait and 1 s of timer accuracy stays under a minute
WAIT_DEVICE = 8
WAIT_DRIVER = 8
WAIT_LINK = 10
COMMAND_TIMEOUT = 10
# How long after a repair its event series is pushed, so a metrics outage shorter than this
# still delivers the warning.
EVENT_WINDOW = 1800
PUSH_TIMEOUT = 5
# How long a command the operator runs waits for a guard run in progress.
OPERATOR_LOCK_WAIT = 90
# Power saving is turned off by writing these values; the files exist only where the
# link supports the feature, and only the chip and its parent port are touched.
LINK_FILES = ("l0s_aspm", "l1_aspm", "l1_1_aspm", "l1_2_aspm", "l1_1_pcipm", "l1_2_pcipm", "clkpm")
# Everything the guard keeps between runs. A saved file must hold every key: a missing one
# could be a spent try count that was lost.
DEFAULT_STATE = {
    "identity": None, "halted": None, "fault": None, "tries": 0, "repairs": 0, "repairs_ok": 0,
    "last_repair": 0, "last_repair_start_us": 0, "last_repair_ok": None, "journal_cursor": None,
    "journal_floor_us": 0, "events": [], "power": None, "found_power": None,
}
STATES = ("ok", "lost", "halted", "no_identity", "identity_mismatch", "unreadable")


class Host:
    """Everything the guard does to the machine, so tests can stand in for it."""

    def __init__(self, sys_root: str = "/sys") -> None:
        self.sys = sys_root

    def path(self, *parts: str) -> str:
        return os.path.join(self.sys, *parts)

    def read(self, path: str) -> str | None:
        try:
            with open(path) as handle:
                return handle.read().strip()
        except OSError:
            return None

    def write(self, path: str, value: str) -> bool:
        try:
            with open(path, "w") as handle:
                handle.write(value)
            return True
        except OSError as error:
            print("cannot write %r to %s: %s" % (value, path, error), file=sys.stderr)
            return False

    def config_head(self, bdf: str) -> bytes | None:
        try:
            with open(self.path("bus", "pci", "devices", bdf, "config"), "rb") as handle:
                return handle.read(4)
        except OSError:
            return None

    def run(self, argv: list[str], timeout: float = COMMAND_TIMEOUT) -> tuple[int, str]:
        try:
            result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as error:
            return 127, str(error)
        return result.returncode, result.stdout if result.returncode == 0 else result.stderr + result.stdout

    def sleep(self, seconds: float) -> None:
        time.sleep(seconds)

    def now(self) -> float:
        return time.time()

    def monotonic(self) -> float:
        return time.monotonic()


class Guard:
    def __init__(self, host: Host, nic: str, bridge: str, state_dir: str) -> None:
        self.host = host
        self.nic = nic
        self.bridge = bridge
        self.state_dir = state_dir
        self.state_file = os.path.join(state_dir, "state.json")
        self.state = self.load()
        self.cycle_started = host.monotonic()
        self.state_name = "ok"
        self.reason = ""

    # State kept between runs -------------------------------------------------------

    def load(self) -> dict:
        state, damaged = copy.deepcopy(DEFAULT_STATE), False
        try:
            with open(self.state_file) as handle:
                saved = json.load(handle)
            if not isinstance(saved, dict) or set(DEFAULT_STATE) - set(saved) or not self.well_formed(saved):
                raise ValueError("incomplete or wrong state")
            state = saved
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            # A guard that cannot read what it decided before must not act as if it were new:
            # the halt or the fault it forgot may be what stops a repair loop.
            damaged = True
        if damaged:
            state["halted"] = {"reason": "state", "detail": "the state file could not be read", "since": int(self.host.now())}
        return state

    @staticmethod
    def well_formed(state: dict) -> bool:
        """A saved state with a wrong type could hide a spent try count, so it is treated like a damaged file."""
        def count(value) -> bool:
            return isinstance(value, int) and not isinstance(value, bool) and value >= 0
        fault, identity = state["fault"], state["identity"]
        return (all(count(state[key]) for key in ("tries", "repairs", "repairs_ok", "last_repair", "last_repair_start_us", "journal_floor_us"))
                and (fault is None or (isinstance(fault, dict) and isinstance(fault.get("reason"), str) and count(fault.get("since"))))
                and (identity is None or (isinstance(identity, dict) and all(isinstance(identity.get(key), str) for key in ("bdf", "parent", "bus", "vendor", "device", "driver", "mac"))))
                and (state["halted"] is None or isinstance(state["halted"], dict))
                and isinstance(state["events"], list) and all(count(event) for event in state["events"])
                and (state["journal_cursor"] is None or isinstance(state["journal_cursor"], str)))

    def save(self) -> None:
        os.makedirs(self.state_dir, exist_ok=True)
        temporary = self.state_file + ".new"
        with open(temporary, "w") as handle:
            json.dump(self.state, handle, indent=1, sort_keys=True)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, self.state_file)
        # The rename must be on disk before the PCI write it protects against.
        directory = os.open(self.state_dir, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def say(self, message: str) -> None:
        print(message, flush=True)

    # Reading the chip ----------------------------------------------------------------

    def device_dir(self, bdf: str) -> str:
        return self.host.path("bus", "pci", "devices", bdf)

    def ids(self, bdf: str) -> tuple[str | None, str | None]:
        base = self.device_dir(bdf)
        return self.host.read(base + "/vendor"), self.host.read(base + "/device")

    def lost_on_bus(self, bdf: str) -> bool | None:
        """True when the chip's config space reads all ones, False when it answers, None if unreadable."""
        for attempt in range(3):
            head = self.host.config_head(bdf)
            if head is None or len(head) < 4:
                return None
            if head != b"\xff\xff\xff\xff":
                return False
            if attempt < 2:
                self.host.sleep(0.5)
        return True

    def lost_now(self, bdf: str) -> bool | None:
        """One config read, no wait: True for all ones, False when it answers, None if unreadable.

        The slow `lost_on_bus` confirms a loss; this one sits directly after the last identity
        probe and avoids any deliberate sleep before the write. It rechecks that the chip is
        still silent. It does not make the reads atomic and cannot see a name or MAC change.
        """
        head = self.host.config_head(bdf)
        if head is None or len(head) < 4:
            return None
        return head == b"\xff\xff\xff\xff"

    def driver_of(self, bdf: str) -> str | None:
        link = self.device_dir(bdf) + "/driver"
        return os.path.basename(os.path.realpath(link)) if os.path.islink(link) else None

    def nic_dir(self) -> str:
        return self.host.path("class", "net", self.nic)

    def master_of(self, nic: str) -> str | None:
        link = self.host.path("class", "net", nic, "master")
        return os.path.basename(os.path.realpath(link)) if os.path.islink(link) else None

    def bus_of(self, bdf: str) -> str:
        return bdf.rsplit(":", 1)[0]

    def bus_rescan_file(self, bus: str) -> str:
        return self.host.path("class", "pci_bus", bus, "rescan")

    # Learning the identity ---------------------------------------------------------------

    def learn(self) -> tuple[dict | None, str]:
        """Read the chip's address and parent port from the NIC. Returns (identity, why not)."""
        link = self.nic_dir() + "/device"
        if not os.path.islink(link):
            return None, "%s is not a PCI network port of this host" % self.nic
        real = os.path.realpath(link)
        bdf = os.path.basename(real)
        parent = os.path.basename(os.path.dirname(real))
        if not BDF.match(bdf):
            return None, "%s does not sit on a PCI address" % self.nic
        if not BDF.match(parent):
            return None, "%s has no parent PCI port to rescan (it is on the root bus)" % self.nic
        if self.lost_on_bus(bdf) is not False:
            return None, "the chip does not answer, so it is not healthy enough to learn from"
        vendor, device = self.ids(bdf)
        if (vendor, device) != CHIP_ID:
            return None, "%s is %s:%s, not the Intel I226-V" % (self.nic, vendor, device)
        parent_class = self.host.read(self.device_dir(parent) + "/class") or ""
        if not parent_class.startswith("0x0604"):
            return None, "the parent of %s is not a PCI bridge" % self.nic
        bus = self.bus_of(bdf)
        if os.path.realpath(self.host.path("class", "pci_bus", bus, "device")) != os.path.realpath(self.device_dir(parent)):
            return None, "the PCI bus of the chip is not the one below its parent port"
        driver = self.driver_of(bdf)
        if not driver:
            return None, "no driver is bound to the chip"
        if self.master_of(self.nic) != self.bridge:
            return None, "%s is not a port of %s" % (self.nic, self.bridge)
        mac = self.host.read(self.nic_dir() + "/address")
        if not mac:
            return None, "%s has no hardware address" % self.nic
        return {"bdf": bdf, "parent": parent, "bus": bus, "vendor": vendor, "device": device, "driver": driver, "mac": mac}, ""

    def confirm(self, identity: dict) -> tuple[str, str]:
        """Compare the host with what was learned.

        "match": the chip and its port are the learned ones; "partial": the chip is the
        learned one but its network port is not there yet; "gone": the chip is not on the
        bus but its parent port and bus are the learned ones; "mismatch" with the reason.
        """
        bdf, parent, bus = identity["bdf"], identity["parent"], identity["bus"]
        parent_dir = self.device_dir(parent)
        if not os.path.isdir(parent_dir):
            return "mismatch", "the learned parent port is not on the bus"
        if not (self.host.read(parent_dir + "/class") or "").startswith("0x0604"):
            return "mismatch", "the learned parent port is not a PCI bridge any more"
        if os.path.realpath(self.host.path("class", "pci_bus", bus, "device")) != os.path.realpath(parent_dir):
            return "mismatch", "the learned PCI bus is not below the learned parent port"
        link = self.nic_dir() + "/device"
        if os.path.isdir(self.nic_dir()) and (not os.path.islink(link) or os.path.basename(os.path.realpath(link)) != bdf):
            return "mismatch", "%s is not a port of the learned PCI device" % self.nic
        if not os.path.isdir(self.device_dir(bdf)):
            return "gone", ""
        if os.path.basename(os.path.dirname(os.path.realpath(self.device_dir(bdf)))) != parent:
            return "mismatch", "the chip now sits below another port"
        if self.ids(bdf) != (identity["vendor"], identity["device"]):
            return "mismatch", "the device at the learned address is another chip"
        if not os.path.isdir(self.nic_dir()):
            return "partial", ""
        if self.host.read(self.nic_dir() + "/address") != identity["mac"]:
            return "mismatch", "%s has another hardware address" % self.nic
        return "match", ""

    # Power saving ----------------------------------------------------------------------

    def power_items(self, identity: dict) -> list[tuple[str, str, str]]:
        """(device, file, wanted) for the chip and its parent port only."""
        items = []
        for bdf in (identity["bdf"], identity["parent"]):
            for name in LINK_FILES:
                items.append((bdf, "link/" + name, "0"))
            items.append((bdf, "power/control", "on"))
        return items

    def power_report(self, identity: dict) -> dict:
        """What the power saving files say. `unknown` when a runtime power control cannot be read."""
        entries, unknown = [], False
        for bdf, name, wanted in self.power_items(identity):
            value = self.host.read(self.device_dir(bdf) + "/" + name)
            if value is None:
                # A link file the kernel does not offer is unsupported; one that exists and
                # cannot be read, or a missing runtime power control, is not known to be off.
                if name == "power/control" or os.path.lexists(self.device_dir(bdf) + "/" + name):
                    unknown = True
                continue
            entries.append({"device": bdf, "file": name, "value": value, "wanted": wanted})
        return {"entries": entries, "unknown": unknown,
                "on": sum(1 for entry in entries if entry["value"] != entry["wanted"])}

    def power_off(self, identity: dict, deadline: float | None = None) -> dict:
        found = self.power_report(identity)
        if self.state["found_power"] is None:
            self.state["found_power"] = found["entries"]
        for entry in found["entries"]:
            self.say("power saving found: %s %s = %s%s" % (
                entry["device"], entry["file"], entry["value"], "" if entry["value"] == entry["wanted"] else " (will be %s)" % entry["wanted"]))
        for entry in found["entries"]:
            if entry["value"] != entry["wanted"]:
                # The probe can itself cross the deadline, so the clock is read after it.
                if not self.exact(identity, ("match",), answering=True):
                    break
                if deadline is not None and self.host.monotonic() >= deadline:
                    break
                self.host.write(self.device_dir(entry["device"]) + "/" + entry["file"], entry["wanted"])
        after = self.power_report(identity)
        # Values read from a chip that stopped answering after the last write prove nothing.
        if not self.exact(identity, ("match",), answering=True):
            after["unknown"] = True
        for entry in after["entries"]:
            if entry["value"] != entry["wanted"]:
                self.say("power saving still on: %s %s = %s" % (entry["device"], entry["file"], entry["value"]))
        if after["unknown"]:
            self.say("power saving unknown: a power/control file cannot be read")
        # Only a verified result counts as applied for this boot and this chip, so a failed
        # write is tried again on the next run.
        self.state["power"] = {"boot": self.boot_id(), "bdf": identity["bdf"]} if after["on"] == 0 and not after["unknown"] else None
        return after

    def live_chip(self, identity: dict) -> bool:
        """The learned chip, answering, and the guard not halted: the only state in which power saving is read or written."""
        return (self.state["halted"] is None and self.confirm(identity)[0] == "match"
                and self.lost_on_bus(identity["bdf"]) is False)

    def boot_id(self) -> str:
        return self.host.read("/proc/sys/kernel/random/boot_id") or ""

    def power_applied(self, identity: dict) -> bool:
        applied = self.state["power"]
        return bool(applied) and applied["boot"] == self.boot_id() and applied["bdf"] == identity["bdf"]

    # Kernel log --------------------------------------------------------------------------
    def read_journal(self, bdf: str, driver: str) -> bool:
        """Read the kernel records after the saved position once, and say whether one is a fresh loss of this chip."""
        cursor = self.state["journal_cursor"]
        if not cursor and not self.state["journal_floor_us"]:
            self.state["journal_floor_us"] = int(self.host.now() * 1_000_000)
        argv = ["journalctl", "-k", "--no-pager", "-o", "json"]
        argv += ["--after-cursor", cursor] if cursor else ["--since", "@%d" % (self.state["journal_floor_us"] // 1_000_000)]
        code, text = self.host.run(argv)
        if code != 0:
            return False
        # Records from before the learning, the reset or the last repair began are history.
        threshold = max(self.state["journal_floor_us"], self.state["last_repair_start_us"])
        # The kernel writes "<driver> <address>: <message>", and netdev_err adds the interface
        # name ("igc <address> nic1: <message>"): only a line this chip emitted counts.
        mine = re.compile("^" + re.escape(driver) + " " + re.escape(bdf) + r"( \S+)?: " + re.escape(LOG_PAYLOAD) + "$")
        lost = False
        for line in text.splitlines():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if not isinstance(record, dict) or not isinstance(record.get("__CURSOR"), str):
                continue
            self.state["journal_cursor"] = record["__CURSOR"]
            message = record.get("MESSAGE")
            try:
                stamp = int(record.get("__REALTIME_TIMESTAMP", 0))
            except (TypeError, ValueError):
                stamp = 0
            if isinstance(message, str) and mine.search(message) and stamp > threshold:
                lost = True
        return lost

    # Repair ------------------------------------------------------------------------------

    def wait(self, seconds: float, deadline: float, condition) -> bool:
        limit = min(self.host.monotonic() + seconds, deadline)
        while self.host.monotonic() < deadline:
            if condition():
                return True
            if self.host.monotonic() >= limit:
                return False
            self.host.sleep(0.5)
        return False

    def chip_present(self, identity: dict) -> bool:
        return os.path.isdir(self.device_dir(identity["bdf"]))

    def chip_back(self, identity: dict) -> bool:
        return self.chip_present(identity) and self.lost_on_bus(identity["bdf"]) is False

    def expired(self, deadline: float) -> bool:
        if self.host.monotonic() >= deadline:
            self.say("the repair time budget of %d seconds is used up" % REPAIR_BUDGET)
            return True
        return False

    def exact(self, identity: dict, allowed: tuple, answering: bool = False) -> bool:
        """Recheck the learned topology before a write; another device halts, an ambiguous one just stops this try.

        `answering` also requires the chip's config space to read as a live device: the writes
        that follow a recovery (power, bridge, up) belong to a chip that is back, not to one
        that is silent or whose config cannot be read.
        """
        status, detail = self.confirm(identity)
        if status == "mismatch":
            self.halt("identity_mismatch", detail)
        elif status not in allowed:
            self.say("not writing: the chip is %s, which does not prove it is the learned one" % status)
        elif answering and self.lost_on_bus(identity["bdf"]) is not False:
            self.say("not writing: the chip does not answer")
            return False
        return status in allowed

    def run_within(self, argv: list[str], deadline: float) -> tuple[int, str]:
        left = deadline - self.host.monotonic()
        if left <= 0:
            return 127, "the repair time budget is used up"
        return self.host.run(argv, min(COMMAND_TIMEOUT, left))

    def pci_steps(self, identity: dict, deadline: float, logged: bool) -> bool:
        """The hand repair of Dec 21: remove the chip, rescan its bus, the whole bus only if it is still missing.

        Each step is decided from what the host shows now, so a repair that was interrupted
        or already finished by itself resumes where it is: an answering chip is removed only
        on a fresh kernel loss line, or on all ones read now, never on an old fault or an earlier read alone.
        """
        bdf = identity["bdf"]
        if self.chip_present(identity) and (logged or self.lost_on_bus(bdf) is True):
            if not self.exact(identity, ("match",)):
                return False
            # Without a log line the all-ones read is the only evidence, and it is taken again
            # once more, with no wait, directly after the identity probe and before the clock check and the write.
            if not logged and self.lost_now(bdf) is not True:
                self.say("not removing: a current all-ones read could not be confirmed")
                return False
            if self.expired(deadline):
                return False
            if not self.host.write(self.device_dir(bdf) + "/remove", "1"):
                return False
            self.host.sleep(1)
        if self.chip_back(identity):
            return True
        if self.chip_present(identity):
            # Present, not shown to be lost by this run, and not answering: nothing here may write to it.
            self.say("the chip is on the bus but its state cannot be told: not touching it")
            return False
        # The output comes before the last clock check: a blocked log stream must not delay a write that was cleared.
        self.say("rescanning the PCI bus below the parent port")
        if not self.exact(identity, ("match", "gone", "partial")) or self.expired(deadline):
            return False
        if not self.host.write(self.bus_rescan_file(identity["bus"]), "1"):
            return False
        if not self.wait(WAIT_DEVICE, deadline, lambda: self.chip_back(identity)):
            if self.chip_present(identity):
                # Present but not answering is not missing: a wider rescan would not help it.
                self.say("the chip is on the bus but does not answer yet")
                return False
            self.say("the chip is still missing: rescanning the whole bus")
            if not self.exact(identity, ("gone",)) or self.expired(deadline):
                return False
            if not self.host.write(self.host.path("bus", "pci", "rescan"), "1"):
                return False
            if not self.wait(WAIT_DEVICE, deadline, lambda: self.chip_back(identity)):
                self.say("the chip did not come back")
                return False
        return True

    def restore_steps(self, identity: dict, deadline: float) -> bool:
        """With the chip back: driver, power saving, the NIC into the bridge and up. No PCI write happens here."""
        bdf = identity["bdf"]
        if not self.wait(WAIT_DRIVER, deadline, lambda: self.driver_of(bdf) == identity["driver"] and os.path.isdir(self.nic_dir())):
            self.say("the driver did not bind the chip again")
            return False
        # Every write below follows a fresh check that the chip and its port are the learned ones.
        if not self.exact(identity, ("match",), answering=True) or self.expired(deadline):
            return False
        self.power_off(identity, deadline)
        if self.master_of(self.nic) != self.bridge:
            if not self.exact(identity, ("match",), answering=True) or self.expired(deadline):
                return False
            code, text = self.run_within(["ip", "link", "set", self.nic, "master", self.bridge], deadline)
            if code != 0:
                self.say("could not put %s back into %s: %s" % (self.nic, self.bridge, text.strip()))
                return False
        if not self.exact(identity, ("match",), answering=True) or self.expired(deadline):
            return False
        code, text = self.run_within(["ip", "link", "set", self.nic, "up"], deadline)
        if code != 0:
            self.say("could not bring %s up: %s" % (self.nic, text.strip()))
            return False
        return True

    def link(self) -> dict:
        carrier = self.host.read(self.nic_dir() + "/carrier")
        speed = self.host.read(self.nic_dir() + "/speed")
        try:
            mbps = int(speed) if speed is not None else -1
        except ValueError:
            mbps = -1
        return {"carrier": 1 if carrier == "1" else 0, "speed": mbps if mbps > 0 else 0}

    def admin_up(self) -> bool:
        """IFF_UP: the port was set up, whatever its carrier says."""
        try:
            return int(self.host.read(self.nic_dir() + "/flags") or "", 16) & 1 == 1
        except ValueError:
            return False

    def verify(self, identity: dict, deadline: float) -> tuple[bool, bool]:
        """(driver, bridge and administrative up are back, carrier and speed are up). Only the first decides whether the repair is finished."""
        self.wait(WAIT_LINK, deadline, lambda: self.link()["carrier"] == 1 and self.link()["speed"] > 0)
        link = self.link()
        # The endpoint is read again after the last write: a swapped device is not a repair.
        structural = (self.exact(identity, ("match",), answering=True) and self.driver_of(identity["bdf"]) == identity["driver"]
                      and self.master_of(self.nic) == self.bridge and self.admin_up())
        healthy = link["carrier"] == 1 and link["speed"] > 0
        self.say("after the repair: driver %s, bridge %s, up %s, carrier %d, %d Mbit/s: %s" % (
            self.driver_of(identity["bdf"]), self.master_of(self.nic), self.admin_up(), link["carrier"], link["speed"],
            "ok" if structural and healthy else "NOT ok"))
        return structural, healthy

    def halt(self, reason: str, detail: str) -> None:
        self.state["halted"] = {"reason": reason, "detail": detail, "since": int(self.host.now())}
        self.say("guard halted (%s): %s. Nothing is repaired until `reset`." % (reason, detail))

    def recover(self, identity: dict, why: str, logged: bool) -> None:
        """One attempt, counted and saved before its first write so an interruption cannot hide it."""
        # The budget runs from the start of the cycle that saw the loss, journal and config reads included.
        deadline = self.cycle_started + REPAIR_BUDGET
        now = self.host.now()
        if self.state["fault"] is None:
            self.state["fault"] = {"reason": why, "since": int(now)}
        self.state["tries"] += 1
        self.state["repairs"] += 1
        self.state["last_repair"] = int(now)
        self.state["last_repair_start_us"] = int(now * 1_000_000)
        self.state["events"] = [e for e in self.state["events"] if now - e < EVENT_WINDOW] + [int(now)]
        self.save()
        self.say("repairing %s (%s), try %d of %d" % (self.nic, why, self.state["tries"], MAX_TRIES))
        ok = self.pci_steps(identity, deadline, logged)
        if ok and not self.state["halted"]:
            ok = self.restore_steps(identity, deadline)
        healthy = False
        if ok:
            ok, healthy = self.verify(identity, deadline)
        if ok:
            self.state["fault"] = None
            self.state["tries"] = 0
            self.state["repairs_ok"] += 1
            self.state["last_repair_ok"] = 1 if healthy else 0
            self.state_name = "ok"
            return
        self.state["last_repair_ok"] = 0
        if self.state["tries"] >= MAX_TRIES and not self.state["halted"]:
            self.halt("tries", "%d repairs in a row did not bring the port back" % MAX_TRIES)

    # One cycle -----------------------------------------------------------------------------

    def cycle(self) -> None:
        self.cycle_started = self.host.monotonic()
        identity = self.state["identity"]
        if identity is None:
            identity, why = self.learn()
            if identity is None:
                self.state_name, self.reason = "no_identity", why
                self.say("no identity learned: %s" % why)
                self.save()
                return
            self.state["identity"] = identity
            # Nothing decided about an earlier chip may authorize a write to this one.
            self.state["fault"], self.state["power"], self.state["found_power"] = None, None, None
            # Only kernel lines written after this moment can be a new fault.
            self.state["journal_floor_us"] = int(self.host.now() * 1_000_000)
            self.say("learned %s: chip %s below %s, driver %s" % (self.nic, identity["bdf"], identity["parent"], identity["driver"]))
        status, detail = self.confirm(identity)
        if self.state["halted"] is None and status == "mismatch":
            self.halt("identity_mismatch", detail)
        halted = self.state["halted"]
        if halted:
            self.state_name = "identity_mismatch" if halted["reason"] == "identity_mismatch" else "halted"
            self.reason = halted["detail"]
            self.save()
            return
        logged = self.read_journal(identity["bdf"], identity["driver"])
        lost = self.lost_on_bus(identity["bdf"]) if status != "gone" else None
        fault = self.state["fault"]
        if (logged or lost) and not fault and status == "partial":
            self.state_name, self.reason = "unreadable", "the chip answers but its network port is missing, so its hardware address cannot be checked"
        elif logged or lost or fault:
            if self.state["tries"] >= MAX_TRIES:
                self.halt("tries", "%d repairs in a row did not bring the port back" % MAX_TRIES)
                self.state_name, self.reason = "halted", self.state["halted"]["detail"]
                self.save()
                return
            self.state_name = "lost"
            self.reason = ("the kernel logged %s" % LOG_MARK if logged else
                           "config space reads all ones" if lost else "an earlier repair is not finished")
            self.say("%s: %s" % (self.nic, self.reason))
            self.recover(identity, self.reason, bool(logged))
            if self.state["halted"]:
                self.state_name = "identity_mismatch" if self.state["halted"]["reason"] == "identity_mismatch" else "halted"
                self.reason = self.state["halted"]["detail"]
        elif status == "gone":
            self.state_name, self.reason = "unreadable", "the chip is not on the bus and no fault was seen"
        elif lost is None:
            self.state_name, self.reason = "unreadable", "the chip's config space cannot be read"
        elif status == "match" and not self.power_applied(identity):
            self.power_off(identity)
        self.save()

    # What a run reports ------------------------------------------------------------------------

    def metrics(self, host: str) -> list[str]:
        labels = 'host="%s",nic="%s"' % (host, self.nic)
        lines = []
        for name in STATES:
            lines.append('storage_guard_state{%s,state="%s"} %d' % (labels, name, 1 if name == self.state_name else 0))
        lines.append("storage_guard_repairs_total{%s} %d" % (labels, self.state["repairs"]))
        lines.append("storage_guard_repairs_succeeded_total{%s} %d" % (labels, self.state["repairs_ok"]))
        lines.append("storage_guard_failed_tries{%s} %d" % (labels, self.state["tries"]))
        lines.append("storage_guard_last_repair_timestamp_seconds{%s} %d" % (labels, self.state["last_repair"]))
        if self.state["last_repair_ok"] is not None:
            lines.append("storage_guard_last_repair_verified{%s} %d" % (labels, self.state["last_repair_ok"]))
        # One series per repair, pushed for a while after it, so each repair is its own alert
        # and a short metrics outage still delivers every repair made during it.
        for event in self.state["events"]:
            if self.host.now() - event < EVENT_WINDOW:
                lines.append('storage_guard_repair_event{%s,repair="%d"} 1' % (labels, event))
        link = self.link()
        lines.append("storage_guard_link_carrier{%s} %d" % (labels, link["carrier"]))
        lines.append("storage_guard_link_speed_mbps{%s} %d" % (labels, link["speed"]))
        if self.state["identity"]:
            live = self.live_chip(self.state["identity"])
            report = self.power_report(self.state["identity"]) if live else {"unknown": True, "on": 0}
            lines.append("storage_guard_power_saving_items_on{%s} %d" % (labels, report["on"]))
            lines.append("storage_guard_power_saving_unknown{%s} %d" % (labels, 1 if report["unknown"] else 0))
        # Written last, so it only appears when the run got this far.
        lines.append("storage_guard_heartbeat_timestamp_seconds{%s} %d" % (labels, int(self.host.now())))
        return lines

    def firmware(self) -> dict:
        """Driver and firmware version of the NIC from `ethtool -i`; the PCI address is left out."""
        code, text = self.host.run(["ethtool", "-i", self.nic])
        info = {}
        if code == 0:
            for line in text.splitlines():
                key, _, value = line.partition(":")
                if key in ("driver", "version", "firmware-version"):
                    info[key.replace("-", "_")] = value.strip()
        return info

    def status(self) -> dict:
        identity = self.state["identity"] or self.learn()[0]
        # The slow firmware query comes first so no decision reading waits behind it.
        firmware = self.firmware()
        verified, chip, topology = False, "unknown", "unknown"
        report = {"entries": [], "unknown": True, "on": 0}
        if identity:
            present = os.path.isdir(self.device_dir(identity["bdf"]))
            topology = self.confirm(identity)[0]
            reading = self.lost_on_bus(identity["bdf"]) if present else None
            verified = self.state["halted"] is None and topology == "match" and reading is False
            if verified:
                report = self.power_report(identity)
            # One snapshot: the identity is read again after the slow config confirmation and the
            # config once more directly after it, with no wait between them; any difference from the
            # first take makes nothing confirmed.
            again = self.confirm(identity)[0]
            reading_again = self.lost_now(identity["bdf"]) if os.path.isdir(self.device_dir(identity["bdf"])) else None
            if again != topology or reading_again != reading:
                topology, chip, verified = "changing", "unknown", False
                report = {"entries": [], "unknown": True, "on": 0}
            else:
                chip = "missing" if not present else "unreadable" if reading is None else "all-ones" if reading else "answering"
        return {
            "nic": self.nic,
            "bridge": self.bridge,
            "identity_known": identity is not None,
            "identity": identity,
            "identity_confirmed": verified,
            # What the learned ids, parent port and network name say, whether or not the chip answers:
            # match, gone (absent below the learned parent), partial or mismatch.
            "topology": topology,
            "chip": chip,
            "halted": self.state["halted"],
            "fault": self.state["fault"],
            "failed_tries": self.state["tries"],
            "repairs": self.state["repairs"],
            "power_saving_off": verified and not report["unknown"] and report["on"] == 0,
            "power_saving_unknown": report["unknown"],
            "power": report["entries"],
            "power_found_first": self.state["found_power"],
            "ethtool": firmware,
        }


def push(url: str, body: str) -> None:
    request = urllib.request.Request(url, data=body.encode(), method="POST")
    with urllib.request.urlopen(request, timeout=PUSH_TIMEOUT) as response:
        response.read()


def take_lock(handle, wait: bool) -> bool:
    """The timer's run skips when another run holds the lock; an operator command waits for it."""
    deadline = time.monotonic() + (OPERATOR_LOCK_WAIT if wait else 0)
    while True:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.5)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="storage-guard.py", description=__doc__.split("\n")[0])
    parser.add_argument("--nic", required=True)
    parser.add_argument("--bridge", required=True)
    parser.add_argument("--state-dir", default="/var/lib/storage-guard")
    parser.add_argument("--sys-root", default="/sys", help=argparse.SUPPRESS)
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("run")
    run.add_argument("url", nargs="?")
    commands.add_parser("status")
    commands.add_parser("power")
    reset = commands.add_parser("reset")
    reset.add_argument("--forget-identity", action="store_true")
    args = parser.parse_args(argv)

    os.makedirs(args.state_dir, exist_ok=True)
    with open(os.path.join(args.state_dir, "lock"), "w") as lock:
        if not take_lock(lock, wait=args.command != "run"):
            print("another storage-guard run holds the lock", file=sys.stderr)
            return 0 if args.command == "run" else 1
        guard = Guard(Host(args.sys_root), args.nic, args.bridge, args.state_dir)
        if args.command == "status":
            print(json.dumps(guard.status(), indent=1, sort_keys=True))
        elif args.command == "power":
            identity = guard.state["identity"] or guard.learn()[0]
            if identity is None:
                print("no chip identity yet: %s" % guard.learn()[1], file=sys.stderr)
                return 1
            if not guard.live_chip(identity):
                print("power saving left alone: the chip is not the learned one, answering", file=sys.stderr)
                return 1
            guard.state["identity"] = identity
            report = guard.power_off(identity)
            guard.save()
            print(json.dumps(report["entries"], indent=1))
            return 0 if report["on"] == 0 and not report["unknown"] else 1
        elif args.command == "reset":
            guard.state["halted"] = None
            guard.state["tries"] = 0
            # Records from before the reset are not new faults; later ones are.
            guard.state["journal_cursor"] = None
            guard.state["journal_floor_us"] = int(guard.host.now() * 1_000_000)
            if args.forget_identity:
                # What was decided about the old chip authorizes nothing for a newly learned one.
                for key in ("identity", "fault", "power", "found_power"):
                    guard.state[key] = None
            guard.save()
            print("reset: the guard acts again on the next run")
        else:
            guard.cycle()
            body = "\n".join(guard.metrics(socket.gethostname())) + "\n"
            if args.url:
                try:
                    push(args.url, body)
                except Exception as error:  # a metrics outage must not stop the next repair check
                    print("push failed: %r" % error, file=sys.stderr)
            else:
                sys.stdout.write(body)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
