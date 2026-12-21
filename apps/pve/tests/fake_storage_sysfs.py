"""A fake sysfs tree with the storage port's network chip in it, for the storage guard tests.

The tree has the shape of the real sysfs: /sys/class/net/<nic> and /sys/bus/pci/devices/<bdf>
are symlinks into /sys/devices/pci0000:00/<parent>/<bdf>, and a write to `remove` or
`rescan` changes the tree the way the kernel does.
"""

import importlib.util
import os
import pathlib
import shutil

SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "src" / "deploy" / "files" / "storage-guard.py"
spec = importlib.util.spec_from_file_location("storage_guard", SCRIPT)
guard_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard_module)

LOST = b"\xff\xff\xff\xff"
HEALTHY = b"\x86\x80\x5c\x12"


class FakeHost(guard_module.Host):
    """A sysfs tree plus stand-ins for ip, journalctl, ethtool and the clock."""

    def __init__(self, root, bdf="0000:04:00.0", parent="0000:00:02.1", chip_id=("0x8086", "0x125c")):
        super().__init__(str(root / "sys"))
        self.root = root
        self.bdf, self.parent, self.chip_id = bdf, parent, chip_id
        self.clock = 1_000_000.0
        self.writes = []
        self.commands = []
        self.kernel_log = ""
        self.comes_back = "parent"  # which rescan brings the chip back: parent, bus or never
        self.carrier, self.speed = "1", "1000"
        self.in_bridge = True
        self.sys_dir = root / "sys"
        self.tree()

    def tree(self):
        sys_dir = self.sys_dir
        top = sys_dir / "devices" / "pci0000:00"
        for name in ("bus/pci/devices", "class/net", "devices/virtual/net/vmbr1"):
            (sys_dir / name).mkdir(parents=True, exist_ok=True)
        self.port = top / self.parent
        self.make_device(self.port, "0x1022", "0x14ba", "0x060400", chip=False)
        # A second, unrelated device below the same bus, with power saving on.
        self.make_device(top / "0000:00:02.2", "0x1022", "0x14ba", "0x060400", chip=False)
        self.make_chip()
        self.link_bus(top / self.parent)
        self.link_bus(top / "0000:00:02.2")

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
        for name in guard_module.LINK_FILES:
            (path / "link" / name).write_text("1\n")
        if chip:
            driver = self.sys_dir / "bus" / "pci" / "drivers" / "igc"
            driver.mkdir(parents=True, exist_ok=True)
            if not (path / "driver").is_symlink():
                (path / "driver").symlink_to(driver)
            net = path / "net" / "nic1"
            net.mkdir(parents=True, exist_ok=True)
            (net / "address").write_text("aa:bb:cc:00:11:22\n")
            (net / "carrier").write_text(self.carrier + "\n")
            (net / "speed").write_text(self.speed + "\n")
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

    def fall_off(self):
        (self.port / self.bdf / "config").write_bytes(LOST)

    def set_config(self, data):
        (self.port / self.bdf / "config").write_bytes(data)

    def file(self, device, name):
        return (self.sys_dir / "devices" / "pci0000:00" / device / name if device != self.bdf
                else self.port / self.bdf / name).read_text().strip()

    def write(self, path, value):
        self.writes.append((path.replace(str(self.sys_dir), "").lstrip("/"), value))
        if path.endswith("/remove"):
            shutil.rmtree(os.path.realpath(os.path.dirname(path)))
            os.unlink(os.path.dirname(path))
            os.unlink(str(self.sys_dir / "class" / "net" / "nic1"))
            self.in_bridge = False
            return True
        if path.endswith("/rescan"):
            scope = "parent" if "devices/" + self.parent in path else "bus"
            if self.comes_back in (scope, "parent") and (scope == "parent" or self.comes_back == "bus") \
                    and self.comes_back != "never" and not (self.port / self.bdf).exists():
                self.make_chip()
            return True
        return super().write(path, value)

    def run(self, argv):
        self.commands.append(argv)
        if argv[0] == "journalctl":
            return 0, self.kernel_log
        if argv[:3] == ["ip", "link", "set"] and argv[4] == "master":
            net = self.port / self.bdf / "net" / "nic1"
            (net / "master").symlink_to(self.sys_dir / "devices" / "virtual" / "net" / argv[5])
            self.in_bridge = True
            return 0, ""
        if argv[0] == "ip":
            return 0, ""
        if argv[0] == "ethtool":
            return 0, "driver: igc\nversion: 6.14.11-2-pve\nfirmware-version: 2.17, 0x80000308\nbus-info: " + self.bdf + "\n"
        return 127, ""

    def sleep(self, seconds):
        self.clock += seconds

    def now(self):
        return self.clock

    def read(self, path):
        if path == "/proc/sys/kernel/random/boot_id":
            return "boot-1"
        return super().read(path)

    def destructive(self):
        return [w for w in self.writes if w[0].endswith(("remove", "rescan"))]
