"""A fake sysfs tree with an NVIDIA card in it, for the gpu-functions and pve-prepare tests."""

import pathlib


class FakeSysfs:
    def __init__(self, root):
        self.root = pathlib.Path(root)
        (self.root / "bus" / "pci" / "devices").mkdir(parents=True)
        (self.root / "bus" / "pci" / "drivers").mkdir(parents=True)

    def device(self, bdf, vendor, device, device_class, group, driver=None, subsystem=("0x1043", "0x89f1")):
        directory = self.root / "bus" / "pci" / "devices" / bdf
        directory.mkdir()
        for name, value in (
            ("vendor", vendor),
            ("device", device),
            ("class", device_class),
            ("subsystem_vendor", subsystem[0]),
            ("subsystem_device", subsystem[1]),
        ):
            (directory / name).write_text(value + "\n")
        group_devices = self.root / "kernel" / "iommu_groups" / str(group) / "devices"
        group_devices.mkdir(parents=True, exist_ok=True)
        (group_devices / bdf).symlink_to(directory)
        (directory / "iommu_group").symlink_to(group_devices.parent)
        if driver:
            driver_dir = self.root / "bus" / "pci" / "drivers" / driver
            driver_dir.mkdir(exist_ok=True)
            (directory / "driver").symlink_to(driver_dir)

    def kvm(self, module="kvm_intel", nested="Y"):
        """The KVM module's nested virtualization setting, as the kernel prints it."""
        parameters = self.root / "module" / module / "parameters"
        parameters.mkdir(parents=True, exist_ok=True)
        (parameters / "nested").write_text(nested + "\n")

    def card(self, group=14, driver="vfio-pci", gpu_group=None, audio_group=None):
        self.device("0000:01:00.0", "0x10de", "0x2c02", "0x030000", gpu_group or group, driver)
        self.device("0000:01:00.1", "0x10de", "0x22e9", "0x040300", audio_group or group, driver)
