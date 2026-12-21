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
kernel logged "PCIe link lost" for its address. No carrier and a slow link are reported and
never repaired, because a pulled cable is not a lost chip.

The chip's address and its parent port are never written down here. They are read from the
NIC while it is healthy (config space readable, driver bound, NIC in the bridge, vendor
and device id the I226-V's) and kept in the state directory. Anything that does not match
what was learned halts the guard instead of guessing. After three failed tries it also
halts, until `reset`.
"""

from __future__ import annotations

import argparse
import fcntl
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
# The kernel line igc writes when it reads all ones from the chip.
LOG_MARK = "PCIe link lost"
# Seconds each wait in a repair may take; the whole repair stays under about a minute.
WAIT_DEVICE = 10
WAIT_DRIVER = 10
WAIT_LINK = 15
COMMAND_TIMEOUT = 10
PUSH_TIMEOUT = 5
# Power saving is turned off by writing these values; the files exist only where the
# link supports the feature, and only the chip and its parent port are touched.
LINK_FILES = ("l0s_aspm", "l1_aspm", "l1_1_aspm", "l1_2_aspm", "l1_1_pcipm", "l1_2_pcipm", "clkpm")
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

    def run(self, argv: list[str]) -> tuple[int, str]:
        try:
            result = subprocess.run(argv, capture_output=True, text=True, timeout=COMMAND_TIMEOUT)
        except (OSError, subprocess.TimeoutExpired) as error:
            return 127, str(error)
        return result.returncode, result.stdout if result.returncode == 0 else result.stderr + result.stdout

    def sleep(self, seconds: float) -> None:
        time.sleep(seconds)

    def now(self) -> float:
        return time.time()


class Guard:
    def __init__(self, host: Host, nic: str, bridge: str, state_dir: str) -> None:
        self.host = host
        self.nic = nic
        self.bridge = bridge
        self.state_dir = state_dir
        self.state_file = os.path.join(state_dir, "state.json")
        self.state = self.load()
        self.state_name = "ok"
        self.reason = ""

    # State kept between runs -------------------------------------------------------

    def load(self) -> dict:
        try:
            with open(self.state_file) as handle:
                state = json.load(handle)
        except (OSError, ValueError):
            state = {}
        state.setdefault("identity", None)
        state.setdefault("halted", None)
        state.setdefault("tries", 0)
        state.setdefault("repairs", 0)
        state.setdefault("repairs_ok", 0)
        state.setdefault("last_repair", 0)
        state.setdefault("last_repair_ok", None)
        state.setdefault("log_cursor", 0)
        state.setdefault("power_boot_id", None)
        state.setdefault("found_power", None)
        return state

    def save(self) -> None:
        os.makedirs(self.state_dir, exist_ok=True)
        temporary = self.state_file + ".new"
        with open(temporary, "w") as handle:
            json.dump(self.state, handle, indent=1, sort_keys=True)
        os.replace(temporary, self.state_file)

    def say(self, message: str) -> None:
        print(message, flush=True)

    # Reading the chip ----------------------------------------------------------------

    def device_dir(self, bdf: str) -> str:
        return self.host.path("bus", "pci", "devices", bdf)

    def ids(self, bdf: str) -> tuple[str | None, str | None]:
        base = self.device_dir(bdf)
        return self.host.read(base + "/vendor"), self.host.read(base + "/device")

    def lost_on_bus(self, bdf: str) -> bool | None:
        """True when the chip's config space reads all ones or the device is gone, None if unreadable."""
        if not os.path.isdir(self.device_dir(bdf)):
            return True
        for attempt in range(3):
            head = self.host.config_head(bdf)
            if head is None or len(head) < 4:
                return None
            if head != b"\xff\xff\xff\xff":
                return False
            if attempt < 2:
                self.host.sleep(0.5)
        return True

    def driver_of(self, bdf: str) -> str | None:
        link = self.device_dir(bdf) + "/driver"
        return os.path.basename(os.path.realpath(link)) if os.path.islink(link) else None

    def nic_dir(self) -> str:
        return self.host.path("class", "net", self.nic)

    def master_of(self, nic: str) -> str | None:
        link = self.host.path("class", "net", nic, "master")
        return os.path.basename(os.path.realpath(link)) if os.path.islink(link) else None

    def kernel_lost(self, bdf: str, since: float) -> bool:
        code, text = self.host.run(["journalctl", "-k", "--no-pager", "-o", "cat", "--since", "@%d" % int(since)])
        if code != 0:
            return False
        return any(LOG_MARK in line and bdf in line for line in text.splitlines())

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
        driver = self.driver_of(bdf)
        if not driver:
            return None, "no driver is bound to the chip"
        if self.master_of(self.nic) != self.bridge:
            return None, "%s is not a port of %s" % (self.nic, self.bridge)
        mac = self.host.read(self.nic_dir() + "/address")
        if not mac:
            return None, "%s has no hardware address" % self.nic
        return {"bdf": bdf, "parent": parent, "vendor": vendor, "device": device, "driver": driver, "mac": mac}, ""

    def confirm(self, identity: dict) -> str:
        """Why the host no longer matches what was learned, or an empty string."""
        bdf, parent = identity["bdf"], identity["parent"]
        if not os.path.isdir(self.device_dir(bdf)):
            return ""
        real = os.path.realpath(self.device_dir(bdf))
        if os.path.basename(os.path.dirname(real)) != parent:
            return "the chip now sits below %s, not the learned parent port" % os.path.basename(os.path.dirname(real))
        if self.ids(bdf) != (identity["vendor"], identity["device"]):
            return "the device at the learned address changed"
        link = self.nic_dir() + "/device"
        if os.path.islink(link) and os.path.basename(os.path.realpath(link)) != bdf:
            return "%s now belongs to another PCI device" % self.nic
        return ""

    # Power saving ----------------------------------------------------------------------

    def power_items(self, identity: dict) -> list[tuple[str, str, str]]:
        """(device, file, wanted) for the chip and its parent port only."""
        items = []
        for bdf in (identity["bdf"], identity["parent"]):
            for name in LINK_FILES:
                items.append((bdf, "link/" + name, "0"))
            items.append((bdf, "power/control", "on"))
        return items

    def power_state(self, identity: dict) -> list[dict]:
        found = []
        for bdf, name, wanted in self.power_items(identity):
            value = self.host.read(self.device_dir(bdf) + "/" + name)
            if value is not None:
                found.append({"device": bdf, "file": name, "value": value, "wanted": wanted})
        return found

    def power_off(self, identity: dict) -> list[dict]:
        before = self.power_state(identity)
        if self.state["found_power"] is None:
            self.state["found_power"] = before
        for entry in before:
            self.say("power saving found: %s %s = %s%s" % (
                entry["device"], entry["file"], entry["value"], "" if entry["value"] == entry["wanted"] else " (will be %s)" % entry["wanted"]))
        for entry in before:
            if entry["value"] != entry["wanted"]:
                self.host.write(self.device_dir(entry["device"]) + "/" + entry["file"], entry["wanted"])
        after = self.power_state(identity)
        for entry in after:
            if entry["value"] != entry["wanted"]:
                self.say("power saving still on: %s %s = %s" % (entry["device"], entry["file"], entry["value"]))
        self.state["power_boot_id"] = self.boot_id()
        return after

    def boot_id(self) -> str:
        return self.host.read("/proc/sys/kernel/random/boot_id") or ""

    @staticmethod
    def power_on_count(entries: list[dict]) -> int:
        return sum(1 for entry in entries if entry["value"] != entry["wanted"])

    # Repair ------------------------------------------------------------------------------

    def wait(self, seconds: float, condition) -> bool:
        waited = 0.0
        while True:
            if condition():
                return True
            if waited >= seconds:
                return False
            self.host.sleep(0.5)
            waited += 0.5

    def chip_back(self, identity: dict) -> bool:
        bdf = identity["bdf"]
        return os.path.isdir(self.device_dir(bdf)) and self.lost_on_bus(bdf) is False

    def repair(self, identity: dict, why: str) -> bool:
        """The hand repair of Dec 21: remove the chip, rescan its parent, put the NIC back in the bridge."""
        bdf, parent = identity["bdf"], identity["parent"]
        self.state["repairs"] += 1
        self.state["last_repair"] = int(self.host.now())
        self.say("repairing %s (%s): remove, rescan %s" % (self.nic, why, parent))
        if os.path.isdir(self.device_dir(bdf)):
            self.host.write(self.device_dir(bdf) + "/remove", "1")
            self.host.sleep(1)
        self.host.write(self.device_dir(parent) + "/rescan", "1")
        if not self.wait(WAIT_DEVICE, lambda: self.chip_back(identity)):
            self.say("the chip is still missing after the parent rescan: rescanning the whole bus")
            self.host.write(self.host.path("bus", "pci", "rescan"), "1")
            if not self.wait(WAIT_DEVICE, lambda: self.chip_back(identity)):
                self.say("the chip did not come back")
                return False
        problem = self.confirm(identity)
        if problem:
            self.halt("identity_mismatch", problem)
            return False
        if not self.wait(WAIT_DRIVER, lambda: self.driver_of(bdf) == identity["driver"]
                         and os.path.isdir(self.nic_dir())):
            self.say("the driver did not bind the chip again")
            return False
        if self.host.read(self.nic_dir() + "/address") != identity["mac"] \
                or os.path.basename(os.path.realpath(self.nic_dir() + "/device")) != bdf:
            self.halt("identity_mismatch", "the port that came back is not %s" % self.nic)
            return False
        self.power_off(identity)
        if self.master_of(self.nic) != self.bridge:
            code, text = self.host.run(["ip", "link", "set", self.nic, "master", self.bridge])
            if code != 0:
                self.say("could not put %s back into %s: %s" % (self.nic, self.bridge, text.strip()))
                return False
        code, text = self.host.run(["ip", "link", "set", self.nic, "up"])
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

    def verify(self, identity: dict) -> bool:
        """Driver bound, NIC in the bridge, carrier and speed. Reported, never a reason to repair again."""
        self.wait(WAIT_LINK, lambda: self.link()["carrier"] == 1 and self.link()["speed"] > 0)
        link = self.link()
        ok = (self.driver_of(identity["bdf"]) == identity["driver"] and self.master_of(self.nic) == self.bridge
              and link["carrier"] == 1 and link["speed"] > 0)
        self.say("after the repair: driver %s, bridge %s, carrier %d, %d Mbit/s: %s" % (
            self.driver_of(identity["bdf"]), self.master_of(self.nic), link["carrier"], link["speed"],
            "ok" if ok else "NOT ok"))
        return ok

    def halt(self, reason: str, detail: str) -> None:
        self.state["halted"] = {"reason": reason, "detail": detail, "since": int(self.host.now())}
        self.say("guard halted (%s): %s. Nothing is repaired until `reset`." % (reason, detail))

    # One cycle -----------------------------------------------------------------------------

    def cycle(self) -> None:
        started = self.host.now()
        identity = self.state["identity"]
        if identity is None:
            identity, why = self.learn()
            if identity is None:
                self.state_name, self.reason = "no_identity", why
                self.say("no identity learned: %s" % why)
                self.save()
                return
            self.state["identity"] = identity
            self.say("learned %s: chip %s below %s, driver %s" % (self.nic, identity["bdf"], identity["parent"], identity["driver"]))
        if self.state["power_boot_id"] != self.boot_id():
            self.power_off(identity)
        halted = self.state["halted"]
        if halted:
            self.state_name, self.reason = "halted", halted["detail"]
            self.save()
            return
        problem = self.confirm(identity)
        if problem:
            self.halt("identity_mismatch", problem)
            self.state_name, self.reason = "identity_mismatch", problem
            self.save()
            return
        lost = self.lost_on_bus(identity["bdf"])
        logged = self.kernel_lost(identity["bdf"], self.state["log_cursor"] or started - 30)
        if lost is None and not logged:
            self.state_name, self.reason = "unreadable", "the chip's config space cannot be read"
        elif lost or logged:
            self.state_name = "lost"
            self.reason = "config space reads all ones" if lost else "the kernel logged %s" % LOG_MARK
            self.say("%s: %s" % (self.nic, self.reason))
            ok = self.repair(identity, self.reason)
            if self.state["halted"]:
                self.state_name, self.reason = "halted", self.state["halted"]["detail"]
            elif ok:
                self.state["tries"] = 0
                self.state["repairs_ok"] += 1
                self.state["last_repair_ok"] = 1 if self.verify(identity) else 0
                self.state_name = "ok"
                started = self.host.now()
            else:
                self.state["tries"] += 1
                self.state["last_repair_ok"] = 0
                if self.state["tries"] >= MAX_TRIES:
                    self.halt("tries", "%d repairs in a row did not bring the chip back" % MAX_TRIES)
                    self.state_name, self.reason = "halted", self.state["halted"]["detail"]
        self.state["log_cursor"] = started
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
        link = self.link()
        lines.append("storage_guard_link_carrier{%s} %d" % (labels, link["carrier"]))
        lines.append("storage_guard_link_speed_mbps{%s} %d" % (labels, link["speed"]))
        if self.state["identity"]:
            lines.append("storage_guard_power_saving_items_on{%s} %d" % (
                labels, self.power_on_count(self.power_state(self.state["identity"]))))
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
        power = self.power_state(identity) if identity else []
        halted = self.state["halted"]
        return {
            "nic": self.nic,
            "bridge": self.bridge,
            "identity_known": identity is not None,
            "identity": identity,
            "halted": halted,
            "failed_tries": self.state["tries"],
            "repairs": self.state["repairs"],
            "power_saving_off": identity is not None and self.power_on_count(power) == 0,
            "power": power,
            "power_found_first": self.state["found_power"],
            "ethtool": self.firmware(),
        }


def push(url: str, body: str) -> None:
    request = urllib.request.Request(url, data=body.encode(), method="POST")
    with urllib.request.urlopen(request, timeout=PUSH_TIMEOUT) as response:
        response.read()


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
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("another storage-guard run holds the lock", file=sys.stderr)
            return 0
        guard = Guard(Host(args.sys_root), args.nic, args.bridge, args.state_dir)
        if args.command == "status":
            print(json.dumps(guard.status(), indent=1, sort_keys=True))
        elif args.command == "power":
            identity = guard.state["identity"] or guard.learn()[0]
            if identity is None:
                print("no chip identity yet: %s" % guard.learn()[1], file=sys.stderr)
                return 1
            guard.state["identity"] = identity
            print(json.dumps(guard.power_off(identity), indent=1))
            guard.save()
        elif args.command == "reset":
            guard.state["halted"] = None
            guard.state["tries"] = 0
            if args.forget_identity:
                guard.state["identity"] = None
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
