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


class BootConfigMissingTests(unittest.TestCase):
    WANTED = ["vfio-pci.disable_idle_d3=1"]
    STALE_GRUB = (
        "menuentry 'Proxmox' {\n\tlinux\t/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet\n}\n"
        "menuentry 'Proxmox (recovery mode)' {\n\tlinux\t/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro single\n}\n"
    )

    def test_stale_grub_config_lacks_the_parameter(self):
        self.assertEqual(pve_host.boot_config_missing(self.STALE_GRUB, self.WANTED), self.WANTED)

    def test_current_grub_config_has_it_and_recovery_entries_are_ignored(self):
        current = self.STALE_GRUB.replace("ro quiet", "ro quiet vfio-pci.disable_idle_d3=1")
        self.assertEqual(pve_host.boot_config_missing(current, self.WANTED), [])

    def test_every_normal_entry_must_carry_it(self):
        two = self.STALE_GRUB + "\tlinux /boot/vmlinuz-old root=x ro quiet vfio-pci.disable_idle_d3=1\n"
        self.assertEqual(pve_host.boot_config_missing(two, self.WANTED), self.WANTED)

    def test_a_different_value_or_a_substring_does_not_count(self):
        for line in ("ro vfio-pci.disable_idle_d3=0", "ro xvfio-pci.disable_idle_d3=1"):
            self.assertEqual(pve_host.boot_config_missing("linux /boot/vmlinuz-x " + line, self.WANTED), self.WANTED)

    def test_memtest_entries_are_not_kernel_boot_lines(self):
        grub = (
            "menuentry 'Proxmox' {\n\tlinux\t/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro  quiet vfio-pci.disable_idle_d3=1\n}\n"
            "menuentry 'Proxmox (old)' {\n\tlinux\t/boot/vmlinuz-7.0.10-1-pve root=/dev/mapper/pve-root ro  quiet vfio-pci.disable_idle_d3=1\n}\n"
            "menuentry 'Proxmox (recovery mode)' {\n\tlinux\t/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro single\n}\n"
            "menuentry 'Memory test (memtest86+x64.efi)' {\n\tlinux /boot/memtest86+x64.efi\n}\n"
            "menuentry 'Memory test (memtest86+x64.efi, serial console)' {\n\tlinux /boot/memtest86+x64.efi console=ttyS0,115200\n}\n"
            "menuentry 'Memory test (memtest86+x64.bin)' {\n\tlinux16 /boot/memtest86+x64.bin\n\tlinux /boot/memtest86+ia32.bin console=ttyS0,115200\n}\n"
        )
        self.assertEqual(pve_host.boot_config_missing(grub, self.WANTED), [])
        missing = grub.replace(" vfio-pci.disable_idle_d3=1", "", 1)
        self.assertEqual(pve_host.boot_config_missing(missing, self.WANTED), self.WANTED)

    def test_systemd_boot_entries_use_options_lines(self):
        entry = "title Proxmox\nlinux /v\noptions root=x ro quiet vfio-pci.disable_idle_d3=1\n"
        self.assertEqual(pve_host.boot_config_missing(entry, self.WANTED), [])
        self.assertEqual(pve_host.boot_config_missing(entry.replace(" vfio-pci.disable_idle_d3=1", ""), self.WANTED), self.WANTED)

    def test_no_boot_lines_or_no_text_means_everything_is_missing(self):
        self.assertEqual(pve_host.boot_config_missing("", self.WANTED), self.WANTED)
        self.assertEqual(pve_host.boot_config_missing(None, self.WANTED), self.WANTED)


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
            "boot_config_missing",
            "iommu_kernel_flag",
            "pve_boot_loader",
            "nvidia_pci_ids",
            "gpu_group_conflicts",
            "gpu_running_ready",
            "gpu_state_report",
            "gpu_checks",
            "gpu_check_lines",
            "redact",
            "ifreload_check_passed",
        ):
            self.assertIn(name, filters)


def gpu_state(group="14", driver="vfio-pci", members=(), cmdline=None, groups=1, reset="flr bus"):
    """The facts files/gpu-inspect.py prints for an RTX 5080 and its audio function."""
    def function(bdf, device, kind):
        return {
            "bdf": bdf, "id": f"10de:{device}", "kind": kind, "class": "0x030000",
            "description": f"{bdf} NVIDIA [10de:{device}]", "driver": driver,
            "reset_method": reset, "iommu_group": group, "group_members": [
                {"bdf": "0000:01:00.0", "class": "0x030000", "description": "", "driver": driver},
                {"bdf": "0000:01:00.1", "class": "0x040300", "description": "", "driver": driver},
                *members,
            ] if group else [],
        }
    return {
        "kernel_release": "7.0.14-30-pve",
        "cmdline": cmdline if cmdline is not None else
        "BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet vfio-pci.disable_idle_d3=1",
        "iommu_group_count": groups,
        "functions": [function("0000:01:00.0", "2c02", "gpu"), function("0000:01:00.1", "22e9", "audio")],
    }


BRIDGE = {"bdf": "0000:00:01.1", "class": "0x060400", "description": "PCI bridge", "driver": "pcieport"}
NVME = {"bdf": "0000:02:00.0", "class": "0x010802", "description": "02:00.0 Samsung NVMe [144d:a80c]", "driver": "nvme"}


class GpuGroupConflictTests(unittest.TestCase):
    def test_the_card_alone_or_with_bridges_has_no_conflict(self):
        self.assertEqual(pve_host.gpu_group_conflicts(gpu_state()), [])
        self.assertEqual(pve_host.gpu_group_conflicts(gpu_state(members=[BRIDGE])), [])

    def test_an_unrelated_device_in_the_group_is_a_conflict_named_once(self):
        conflicts = pve_host.gpu_group_conflicts(gpu_state(members=[NVME]))
        self.assertEqual(len(conflicts), 1)
        self.assertIn("IOMMU group 14", conflicts[0])
        self.assertIn("Samsung NVMe", conflicts[0])

    def test_a_device_without_a_description_is_named_by_its_address(self):
        stranger = dict(NVME, description="")
        self.assertIn("0000:02:00.0", pve_host.gpu_group_conflicts(gpu_state(members=[stranger]))[0])

    def test_no_iommu_group_means_nothing_to_report(self):
        self.assertEqual(pve_host.gpu_group_conflicts(gpu_state(group="", groups=0)), [])

    def test_no_nvidia_device_means_nothing_to_report(self):
        self.assertEqual(pve_host.gpu_group_conflicts({"functions": []}), [])
        self.assertEqual(pve_host.gpu_group_conflicts(None), [])


class GpuRunningReadyTests(unittest.TestCase):
    def test_ready_when_groups_flag_and_binding_are_live(self):
        self.assertTrue(pve_host.gpu_running_ready(gpu_state()))

    def test_the_stock_kernel_is_not_ready(self):
        stock = gpu_state(
            driver="", group="", groups=0,
            cmdline="BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet",
        )
        self.assertFalse(pve_host.gpu_running_ready(stock))

    def test_each_missing_piece_is_not_ready(self):
        self.assertFalse(pve_host.gpu_running_ready(gpu_state(groups=0)))
        self.assertFalse(pve_host.gpu_running_ready(gpu_state(driver="nouveau")))
        self.assertFalse(pve_host.gpu_running_ready(gpu_state(cmdline="ro quiet")))
        self.assertFalse(pve_host.gpu_running_ready({"functions": []}))

    def test_a_flag_that_only_looks_like_the_parameter_does_not_count(self):
        self.assertFalse(pve_host.gpu_running_ready(gpu_state(cmdline="ro vfio-pci.disable_idle_d3=0")))


class GpuChecksTests(unittest.TestCase):
    def failed(self, state):
        return [c["name"] for c in pve_host.gpu_checks(state) if not c["ok"]]

    def test_a_host_that_is_ready_passes_every_check(self):
        self.assertEqual(self.failed(gpu_state(members=[BRIDGE])), [])

    def test_a_card_held_by_nouveau_fails_the_binding_of_both_functions(self):
        failed = self.failed(gpu_state(driver="nouveau"))
        self.assertEqual(
            failed, ["0000:01:00.0 is bound to vfio-pci", "0000:01:00.1 is bound to vfio-pci"]
        )

    def test_a_missing_idle_d3_flag_and_an_iommu_pt_flag_each_fail(self):
        self.assertEqual(
            self.failed(gpu_state(cmdline="ro quiet")),
            ["the kernel command line has vfio-pci.disable_idle_d3=1"],
        )
        self.assertEqual(
            self.failed(gpu_state(cmdline="ro iommu=pt vfio-pci.disable_idle_d3=1")),
            ["the kernel command line has no iommu=pt"],
        )

    def test_the_iommu_off_fails_the_groups_and_isolation(self):
        failed = self.failed(gpu_state(group="", groups=0))
        self.assertIn("the IOMMU is on", failed)
        self.assertIn("the card shares its IOMMU group only with itself and bridges", failed)

    def test_a_shared_group_fails_the_isolation_check_and_names_the_device(self):
        checks = pve_host.gpu_checks(gpu_state(members=[NVME]))
        isolation = [c for c in checks if c["name"].startswith("the card shares")][0]
        self.assertFalse(isolation["ok"])
        self.assertIn("Samsung NVMe", isolation["detail"])

    def test_a_gpu_with_no_reset_method_fails(self):
        self.assertEqual(self.failed(gpu_state(reset=None)), ["0000:01:00.0 offers a reset method"])
        self.assertEqual(self.failed(gpu_state(reset="")), ["0000:01:00.0 offers a reset method"])

    def test_no_nvidia_device_fails_the_first_check(self):
        self.assertIn("an NVIDIA device is installed", self.failed({"functions": [], "cmdline": "", "iommu_group_count": 0}))

    def test_lines_start_with_the_count_and_mark_each_check(self):
        lines = pve_host.gpu_check_lines(pve_host.gpu_checks(gpu_state(driver="nouveau")))
        self.assertRegex(lines[0], r"^\d+ of \d+ checks passed$")
        self.assertTrue(any(l.startswith("FAIL 0000:01:00.0 is bound to vfio-pci (driver in use: nouveau)") for l in lines))
        self.assertTrue(any(l.startswith("PASS the IOMMU is on") for l in lines))


class GpuStateReportTests(unittest.TestCase):
    def test_reports_kernel_command_line_groups_and_each_function(self):
        text = "\n".join(pve_host.gpu_state_report(gpu_state(driver="nouveau", members=[NVME])))
        self.assertIn("Running kernel: 7.0.14-30-pve", text)
        self.assertIn("vfio-pci.disable_idle_d3=1", text)
        self.assertIn("IOMMU groups in the running kernel: 1", text)
        self.assertIn("driver: nouveau; reset_method: flr bus; IOMMU group: 14", text)
        self.assertIn("group member: 02:00.0 Samsung NVMe", text)

    def test_says_when_the_iommu_is_off_and_the_card_has_no_driver_or_reset_method(self):
        text = "\n".join(
            pve_host.gpu_state_report(gpu_state(driver="", group="", groups=0, reset=None))
        )
        self.assertIn("the IOMMU is off in the running kernel", text)
        self.assertIn("driver: none; reset_method: none offered; IOMMU group: none", text)


class RedactTests(unittest.TestCase):
    PASSWORD = "s3cret pass'word"

    def test_hides_a_shell_quoted_password(self):
        import shlex
        quoted = shlex.quote(self.PASSWORD)
        self.assertNotEqual(quoted, self.PASSWORD)
        out = pve_host.redact(f"command: pvesm add --password {quoted}", [self.PASSWORD])
        self.assertEqual(out, "command: pvesm add --password ***")

    def test_hides_a_json_escaped_password(self):
        import json
        password = 'a"b\\c'
        escaped = json.dumps(password)[1:-1]
        self.assertNotEqual(escaped, password)
        out = pve_host.redact('{"password": "' + escaped + '"}', [password])
        self.assertEqual(out, '{"password": "***"}')

    def test_hides_the_user_name_as_a_whole_word_only(self):
        out = pve_host.redact("denied for pve on pvesm share", [], ["pve"])
        self.assertEqual(out, "denied for *** on pvesm share")

    def test_ignores_empty_secrets_and_names(self):
        self.assertEqual(pve_host.redact("plain text", ["", None], ["", None]), "plain text")

    def test_joins_lines_and_cuts_a_long_message(self):
        out = pve_host.redact("a\n\n  b\t" + "x" * 1000)
        self.assertTrue(out.startswith("a b "))
        self.assertLessEqual(len(out), pve_host.MAX_ERROR_LENGTH + 3)
        self.assertTrue(out.endswith("..."))

    def test_does_not_change_text_without_secrets(self):
        self.assertEqual(pve_host.redact("mount error(13): Permission denied", ["zzz"], ["nobody"]), "mount error(13): Permission denied")


class IfreloadCheckTests(unittest.TestCase):
    # The line a stock Proxmox VE install produces, as reported from a real host.
    WARNING = 'warning: vmbr0: bridge-fd: value of out range "0": valid attribute range: 2-255'

    def test_a_clean_check_passes(self):
        self.assertTrue(pve_host.ifreload_check_passed(0, "", ""))

    def test_warning_only_stderr_with_exit_1_passes(self):
        self.assertTrue(pve_host.ifreload_check_passed(1, "", self.WARNING + "\n"))

    def test_several_warnings_pass(self):
        self.assertTrue(pve_host.ifreload_check_passed(1, "", self.WARNING + "\n\nwarning: nic0: something\n"))

    def test_an_error_line_on_stderr_fails_even_beside_a_warning(self):
        self.assertFalse(pve_host.ifreload_check_passed(1, "", self.WARNING + "\nerror: /etc/network/interfaces: line 9: unknown attribute\n"))

    def test_an_error_on_stdout_fails_even_with_warning_only_stderr(self):
        self.assertFalse(pve_host.ifreload_check_passed(1, "error: vmbr0: bad config\n", self.WARNING))

    def test_a_failure_with_no_output_fails(self):
        self.assertFalse(pve_host.ifreload_check_passed(1, "", ""))
        self.assertFalse(pve_host.ifreload_check_passed(2, "", "\n  \n"))

    def test_text_that_only_mentions_warning_later_in_a_line_fails(self):
        self.assertFalse(pve_host.ifreload_check_passed(1, "", "fatal: not parsed, warning: x"))


if __name__ == "__main__":
    unittest.main()
