"""Unit tests for src/deploy/filter_plugins/pve_host.py. Run with `python3 -m unittest discover -s tests` from apps/pve."""

import importlib.util
import pathlib
import unittest

PLUGIN = (
    pathlib.Path(__file__).resolve().parent.parent
    / "src"
    / "deploy"
    / "filter_plugins"
    / "pve_host.py"
)
spec = importlib.util.spec_from_file_location("pve_host", PLUGIN)
pve_host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pve_host)

PVEVERSION_93 = "pve-manager/9.3.1/abcdef0123456789 (running kernel: 7.0.6-2-pve)"
PVEVERSION_83 = "pve-manager/8.3.4/deadbeefdeadbeef (running kernel: 6.8.12-8-pve)"

# Shape of `lspci -nn` for an RTX 5080: the GPU and its audio function, plus
# devices that must never be bound.
LSPCI_5080 = """\
00:1f.3 Audio device [0403]: Intel Corporation Device [8086:7a50] (rev 11)
01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GB203 [GeForce RTX 5080] [10de:2c02] (rev a1)
01:00.1 Audio device [0403]: NVIDIA Corporation Device [10de:22e9] (rev a1)
02:00.0 Non-Volatile memory controller [0108]: Samsung Electronics Co Ltd NVMe SSD Controller [144d:a80c]
"""


class PveSeriesTests(unittest.TestCase):
    def test_reads_major_and_minor(self):
        self.assertEqual(pve_host.pve_series(PVEVERSION_93), "9.3")

    def test_rejects_output_without_a_version(self):
        with self.assertRaises(ValueError):
            pve_host.pve_series("command not found")

    def test_accepts_the_minimum_series_and_later_minors(self):
        self.assertTrue(pve_host.pve_series_supported(PVEVERSION_93, "9.3"))
        self.assertTrue(
            pve_host.pve_series_supported("pve-manager/9.10.0/x (running kernel: 7.3)", "9.3")
        )

    def test_rejects_an_older_series(self):
        self.assertFalse(pve_host.pve_series_supported(PVEVERSION_83, "9.3"))
        self.assertFalse(
            pve_host.pve_series_supported("pve-manager/9.2.4/x (running kernel: 6.17)", "9.3")
        )

    def test_rejects_an_untested_major_release(self):
        self.assertFalse(
            pve_host.pve_series_supported("pve-manager/10.0.1/x (running kernel: 7.3)", "9.3")
        )


class KernelCmdlineTests(unittest.TestCase):
    def test_appends_missing_parameters_and_keeps_existing_ones(self):
        self.assertEqual(
            pve_host.kernel_cmdline_with("quiet", ["vfio-pci.disable_idle_d3=1"]),
            "quiet vfio-pci.disable_idle_d3=1",
        )

    def test_is_idempotent(self):
        once = pve_host.kernel_cmdline_with("quiet", ["vfio-pci.disable_idle_d3=1"])
        self.assertEqual(
            pve_host.kernel_cmdline_with(once, ["vfio-pci.disable_idle_d3=1"]), once
        )

    def test_replaces_the_value_of_a_parameter_that_is_already_there(self):
        self.assertEqual(
            pve_host.kernel_cmdline_with(
                "quiet vfio-pci.disable_idle_d3=0 splash", ["vfio-pci.disable_idle_d3=1"]
            ),
            "quiet vfio-pci.disable_idle_d3=1 splash",
        )

    def test_keeps_a_root_line_for_systemd_boot_intact(self):
        current = "root=ZFS=rpool/ROOT/pve-1 boot=zfs"
        self.assertEqual(
            pve_host.kernel_cmdline_with(current, ["intel_iommu=on"]),
            f"{current} intel_iommu=on",
        )

    def test_does_not_add_or_remove_iommu_pt(self):
        self.assertNotIn(
            "iommu=pt", pve_host.kernel_cmdline_with("quiet", ["vfio-pci.disable_idle_d3=1"])
        )
        self.assertIn(
            "iommu=pt",
            pve_host.kernel_cmdline_with("quiet iommu=pt", ["vfio-pci.disable_idle_d3=1"]),
        )

    def test_handles_an_empty_command_line(self):
        self.assertEqual(pve_host.kernel_cmdline_with("", ["quiet"]), "quiet")
        self.assertEqual(pve_host.kernel_cmdline_with(None, ["quiet"]), "quiet")


class IommuFlagTests(unittest.TestCase):
    def test_intel(self):
        self.assertEqual(
            pve_host.iommu_kernel_flag([0, "GenuineIntel", "Intel(R) Core(TM) i9"]),
            "intel_iommu=on",
        )

    def test_amd(self):
        self.assertEqual(
            pve_host.iommu_kernel_flag([0, "AuthenticAMD", "AMD Ryzen 9"]), "amd_iommu=on"
        )

    def test_unknown_vendor_adds_nothing(self):
        self.assertEqual(pve_host.iommu_kernel_flag([0, "HygonGenuine", "Hygon"]), "")
        self.assertEqual(pve_host.iommu_kernel_flag([]), "")
        self.assertEqual(pve_host.iommu_kernel_flag(None), "")


class BootLoaderTests(unittest.TestCase):
    def test_systemd_boot_needs_the_cmdline_file_and_a_uefi_proxmox_boot_tool(self):
        status = "System currently booted with uefi\nABCD-1234 is configured with: uefi (versions: 7.0.6-2-pve)"
        self.assertEqual(pve_host.pve_boot_loader(True, status), "systemd-boot")

    def test_grub_on_uefi_is_grub(self):
        status = "System currently booted with uefi\nABCD-1234 is configured with: grub (versions: 7.0.6-2-pve)"
        self.assertEqual(pve_host.pve_boot_loader(True, status), "grub")

    def test_proxmox_boot_tool_not_set_up_is_grub(self):
        self.assertEqual(
            pve_host.pve_boot_loader(False, "E: /etc/kernel/proxmox-boot-uuids does not exist."),
            "grub",
        )

    def test_cmdline_file_alone_is_not_enough(self):
        self.assertEqual(pve_host.pve_boot_loader(True, ""), "grub")


class NvidiaPciIdsTests(unittest.TestCase):
    def test_finds_the_gpu_and_its_audio_function_only(self):
        self.assertEqual(
            pve_host.nvidia_pci_ids(LSPCI_5080), ["10de:22e9", "10de:2c02"]
        )

    def test_no_nvidia_device_gives_an_empty_list(self):
        self.assertEqual(pve_host.nvidia_pci_ids("00:1f.3 Audio device [0403]: Intel [8086:7a50]"), [])
        self.assertEqual(pve_host.nvidia_pci_ids(""), [])

    def test_a_name_that_mentions_nvidia_does_not_match_another_vendor(self):
        line = "05:00.0 Ethernet controller [0200]: Some NVIDIA-compatible NIC [1234:abcd]"
        self.assertEqual(pve_host.nvidia_pci_ids(line), [])

    def test_does_not_hardcode_a_device_id(self):
        # A different NVIDIA card binds by whatever id lspci reports for it.
        line = "01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GB202 [10de:2b85] (rev a1)"
        self.assertEqual(pve_host.nvidia_pci_ids(line), ["10de:2b85"])

    def test_filter_module_exposes_every_filter(self):
        filters = pve_host.FilterModule().filters()
        for name in (
            "pve_series",
            "pve_series_supported",
            "kernel_cmdline_with",
            "iommu_kernel_flag",
            "pve_boot_loader",
            "nvidia_pci_ids",
        ):
            self.assertIn(name, filters)


if __name__ == "__main__":
    unittest.main()
