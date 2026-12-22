"""A fake sysfs tree with the storage port's network chip in it, for the storage guard tests.

The tree has the shape of the real sysfs: /sys/class/net/<nic> and /sys/bus/pci/devices/<bdf>
are symlinks into /sys/devices/pci0000:00/<parent>/<bdf>, /sys/class/pci_bus/<bus>/device
points at the bridge above that bus, and a write to `remove` or a `rescan` file changes the
tree the way the kernel does: the bus's own rescan file and the whole-bus one can bring the
chip back, optionally after a delay on the fake clock. The kernel log is a list of journal
records read by cursor.
"""

import importlib.util
import json
import os
import pathlib
import shutil

SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "src" / "deploy" / "files" / "storage-guard.py"
spec = importlib.util.spec_from_file_location("storage_guard", SCRIPT)
guard_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard_module)

LOST = b"\xff\xff\xff\xff"
HEALTHY = b"\x86\x80\x5c\x12"
# Typed here, not read from the script: the files the kernel offers for power saving.
LINK_FILE_NAMES = ("l0s_aspm", "l1_aspm", "l1_1_aspm", "l1_2_aspm", "l1_1_pcipm", "l1_2_pcipm", "clkpm")


class FakeHost(guard_module.Host):
    """A sysfs tree plus stand-ins for ip, journalctl, ethtool and the clocks."""

    def __init__(self, root, bdf="0000:04:00.0", parent="0000:00:02.1", chip_id=("0x8086", "0x125c")):
        super().__init__(str(root / "sys"))
        self.root = root
        self.bdf, self.parent, self.chip_id = bdf, parent, chip_id
        self.bus = bdf.rsplit(":", 1)[0]
        self.clock = 1_000_000.0
        self.writes = []
        self.commands = []
        self.journal = []
        self.boot = "boot-1"
        self.comes_back = "bus"  # which rescan brings the chip back: bus, global or never
        self.return_delay = 0.0  # seconds of fake time between the rescan and the chip's return
        self.back_at = None
        self.carrier, self.speed = "1", "1000"
        self.in_bridge = True
        self.fail_commands = set()  # ip subcommands that fail, such as "master" or "up"
        self.fail_writes = set()  # path suffixes whose write fails
        self.driver_binds = True
        self.journal_fails = False
        self.timeouts = []
        self.ip_noop = False
        self.read_delay = 0.0  # seconds one sysfs file read takes
        self.probe_delay = 0.0  # seconds one read of the chip's config space takes
        self.unbridge_on_up = False
        self.new_flags = "0x1003"
        self.ip_delay = 0
        self.sys_dir = root / "sys"
        self.tree()

    # Building the tree ---------------------------------------------------------------

    def tree(self):
        sys_dir = self.sys_dir
        top = sys_dir / "devices" / "pci0000:00"
        for name in ("bus/pci/devices", "class/net", "devices/virtual/net/vmbr1"):
            (sys_dir / name).mkdir(parents=True, exist_ok=True)
        self.port = top / self.parent
        self.make_device(self.port, "0x1022", "0x14ba", "0x060400", chip=False)
        # A second, unrelated bridge with power saving on, and a bus below it.
        self.other = top / "0000:00:02.2"
        self.make_device(self.other, "0x1022", "0x14ba", "0x060400", chip=False)
        self.make_bus(self.bus, self.port)
        self.make_bus("0000:05", self.other)
        self.make_chip()
        self.link_bus(self.port)
        self.link_bus(self.other)

    def make_bus(self, name, bridge):
        bus = self.sys_dir / "class" / "pci_bus" / name
        bus.mkdir(parents=True, exist_ok=True)
        (bus / "rescan").write_text("")
        (bus / "device").symlink_to(bridge)

    def link_bus(self, path):
        link = self.sys_dir / "bus" / "pci" / "devices" / path.name
        if not link.is_symlink():
            link.symlink_to(path)

    def make_device(self, path, vendor, device, device_class, chip):
        path.mkdir(parents=True, exist_ok=True)
        for name, value in (("vendor", vendor), ("device", device), ("class", device_class)):
            (path / name).write_text(value + "\n")
        (path / "config").write_bytes(HEALTHY)
        (path / "power").mkdir(exist_ok=True)
        (path / "power" / "control").write_text("auto\n")
        (path / "link").mkdir(exist_ok=True)
        for name in LINK_FILE_NAMES:
            (path / "link" / name).write_text("1\n")
        if chip:
            driver = self.sys_dir / "bus" / "pci" / "drivers" / "igc"
            driver.mkdir(parents=True, exist_ok=True)
            if self.driver_binds and not (path / "driver").is_symlink():
                (path / "driver").symlink_to(driver)
            net = path / "net" / "nic1"
            net.mkdir(parents=True, exist_ok=True)
            (net / "address").write_text("aa:bb:cc:00:11:22\n")
            (net / "carrier").write_text(self.carrier + "\n")
            (net / "speed").write_text(self.speed + "\n")
            # A netdev the driver creates again starts administratively down.
            (net / "flags").write_text(self.new_flags + "\n")
            (net / "device").symlink_to(path)
            if self.in_bridge:
                (net / "master").symlink_to(self.sys_dir / "devices" / "virtual" / "net" / "vmbr1")
            link = self.sys_dir / "class" / "net" / "nic1"
            if link.is_symlink():
                link.unlink()
            link.symlink_to(net)

    def make_chip(self):
        self.make_device(self.port / self.bdf, *self.chip_id, "0x020000", chip=True)
        link = self.sys_dir / "bus" / "pci" / "devices" / self.bdf
        if not link.is_symlink():
            link.symlink_to(self.port / self.bdf)

    # Things that happen to the chip -----------------------------------------------------

    @property
    def chip_dir(self):
        return self.port / self.bdf

    def fall_off(self):
        (self.chip_dir / "config").write_bytes(LOST)

    def chip_gone(self):
        """The test's own reading of the tree: the chip is missing or its config space reads all ones."""
        return not self.chip_dir.exists() or (self.chip_dir / "config").read_bytes() == LOST

    def set_config(self, data):
        (self.chip_dir / "config").write_bytes(data)

    def log(self, message):
        self.clock += 1
        self.journal.append({"__CURSOR": "c%d" % len(self.journal), "__REALTIME_TIMESTAMP": str(int(self.clock * 1_000_000)),
                             "MESSAGE": message})

    def file(self, device, name):
        base = self.chip_dir if device == self.bdf else self.sys_dir / "devices" / "pci0000:00" / device
        return (base / name).read_text().strip()

    def destructive(self):
        return [w for w in self.writes if w[0].endswith(("remove", "rescan"))]

    # The host's side -----------------------------------------------------------------------

    def bring_chip_back(self):
        self.back_at = None
        self.new_flags = "0x1002"
        if not self.chip_dir.exists():
            self.make_chip()

    def write(self, path, value):
        relative = path.replace(str(self.sys_dir), "").lstrip("/")
        self.writes.append((relative, value))
        if any(relative.endswith(suffix) for suffix in self.fail_writes):
            return False
        if path.endswith("/remove"):
            shutil.rmtree(os.path.realpath(os.path.dirname(path)))
            os.unlink(os.path.dirname(path))
            os.unlink(str(self.sys_dir / "class" / "net" / "nic1"))
            self.in_bridge = False
            return True
        if path.endswith("/rescan"):
            scope = "bus" if "pci_bus/" + self.bus + "/" in path else "global" if path.endswith("bus/pci/rescan") else "other"
            works = {"bus": ("bus", "global"), "global": ("global",)}.get(self.comes_back, ())
            if scope in works and not self.chip_dir.exists():
                if self.return_delay:
                    self.back_at = self.clock + self.return_delay
                else:
                    self.bring_chip_back()
            return True
        return super().write(path, value)

    def run(self, argv, timeout=10):
        self.commands.append(argv)
        self.timeouts.append(timeout)
        if argv[0] == "journalctl":
            if self.journal_fails:
                return 1, "Failed to open journal"
            if "--after-cursor" in argv:
                seen = int(argv[argv.index("--after-cursor") + 1][1:])
                records = self.journal[seen + 1:]
            elif "--since" in argv:
                since = int(argv[argv.index("--since") + 1][1:]) * 1_000_000
                records = [r for r in self.journal if int(r["__REALTIME_TIMESTAMP"]) >= since]
            else:
                records = self.journal[-1:]
            return 0, "".join(json.dumps(record) + "\n" for record in records)
        if argv[:3] == ["ip", "link", "set"]:
            if self.ip_delay > timeout:
                self.clock += timeout
                return 127, "timed out"
            self.clock += self.ip_delay
            if self.ip_noop:
                return 0, ""
            if argv[4] in self.fail_commands:
                return 2, "RTNETLINK answers: Operation not permitted"
            if argv[4] == "up" and self.unbridge_on_up:
                (self.chip_dir / "net" / "nic1" / "master").unlink()
            if argv[4] == "up":
                (self.chip_dir / "net" / "nic1" / "flags").write_text("0x1003\n")
            if argv[4] == "master":
                (self.chip_dir / "net" / "nic1" / "master").symlink_to(self.sys_dir / "devices" / "virtual" / "net" / argv[5])
                self.in_bridge = True
            return 0, ""
        if argv[0] == "ethtool":
            return 0, "driver: igc\nversion: 6.14.11-2-pve\nfirmware-version: 2.17, 0x80000308\nbus-info: " + self.bdf + "\n"
        return 127, ""

    def sleep(self, seconds):
        self.clock += seconds
        if self.back_at is not None and self.clock >= self.back_at:
            self.bring_chip_back()

    def now(self):
        return self.clock

    def monotonic(self):
        return self.clock

    def config_head(self, bdf):
        self.clock += self.probe_delay
        return super().config_head(bdf)

    def read(self, path):
        self.clock += self.read_delay
        if path == "/proc/sys/kernel/random/boot_id":
            return self.boot
        return super().read(path)
