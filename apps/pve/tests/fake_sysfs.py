"""A fake sysfs tree with an NVIDIA card in it, for the gpu-inspect and playbook tests."""

import pathlib


class FakeSysfs:
    def __init__(self, root, iommu=True):
        self.root = pathlib.Path(root)
        (self.root / "bus" / "pci" / "devices").mkdir(parents=True)
        (self.root / "bus" / "pci" / "drivers").mkdir(parents=True)
        if iommu:
            (self.root / "kernel" / "iommu_groups").mkdir(parents=True)

    def device(self, bdf, vendor, device, device_class, group=None, driver=None, reset_method=None):
        directory = self.root / "bus" / "pci" / "devices" / bdf
        directory.mkdir()
        for name, value in (("vendor", vendor), ("device", device), ("class", device_class)):
            (directory / name).write_text(value + "\n")
        if reset_method is not None:
            (directory / "reset_method").write_text(reset_method + "\n")
        if group is not None:
            group_devices = self.root / "kernel" / "iommu_groups" / str(group) / "devices"
            group_devices.mkdir(parents=True, exist_ok=True)
            (group_devices / bdf).symlink_to(directory)
            (directory / "iommu_group").symlink_to(group_devices.parent)
        if driver:
            driver_dir = self.root / "bus" / "pci" / "drivers" / driver
            driver_dir.mkdir(exist_ok=True)
            (directory / "driver").symlink_to(driver_dir)

    def card(self, group=14, driver="vfio-pci", reset_method="flr bus"):
        """The GPU and its audio function, in one IOMMU group (None: the IOMMU is off)."""
        self.device("0000:01:00.0", "0x10de", "0x2c02", "0x030000", group, driver, reset_method)
        self.device("0000:01:00.1", "0x10de", "0x22e9", "0x040300", group, driver, reset_method)

    def bridge(self, bdf="0000:00:01.1", group=14):
        self.device(bdf, "0x8086", "0x1234", "0x060400", group, "pcieport")

    def stranger(self, bdf="0000:02:00.0", group=14):
        """A device that must not share the card's group, here an NVMe drive."""
        self.device(bdf, "0x144d", "0xa80c", "0x010802", group, "nvme")
