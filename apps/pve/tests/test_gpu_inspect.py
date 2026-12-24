"""Runs src/deploy/files/gpu-inspect.py against a fake sysfs tree. Run with `python3 -m unittest discover -s tests` from apps/pve."""

import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

from fake_sysfs import FakeSysfs
import leftovers

leftovers.begin()

SCRIPT = pathlib.Path(__file__).resolve().parent.parent / "src" / "deploy" / "files" / "gpu-inspect.py"


class GpuInspectTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        self.sysfs = FakeSysfs(self.root / "sys")
        self.cmdline = self.root / "cmdline"
        self.cmdline.write_text("BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet\n")

    def inspect(self):
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "--sysfs",
                str(self.root / "sys"),
                "--cmdline-file",
                str(self.cmdline),
                "--kernel-release",
                "7.0.14-30-pve",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_reports_the_kernel_the_command_line_as_written_and_the_group_count(self):
        self.sysfs.card()
        self.sysfs.bridge()
        state = self.inspect()
        self.assertEqual(state["kernel_release"], "7.0.14-30-pve")
        self.assertEqual(
            state["cmdline"], "BOOT_IMAGE=/boot/vmlinuz-7.0.14-30-pve root=/dev/mapper/pve-root ro quiet"
        )
        self.assertEqual(state["iommu_group_count"], 1)

    def test_reports_each_nvidia_function_with_driver_group_and_reset_method(self):
        self.sysfs.card(group=14, driver="nouveau", reset_method="flr bus")
        self.sysfs.bridge(group=14)
        self.sysfs.device("0000:00:1f.3", "0x8086", "0x7a50", "0x040300", 3, "snd_hda_intel")
        functions = {f["bdf"]: f for f in self.inspect()["functions"]}
        self.assertEqual(sorted(functions), ["0000:01:00.0", "0000:01:00.1"])
        gpu = functions["0000:01:00.0"]
        self.assertEqual(
            (gpu["id"], gpu["kind"], gpu["driver"], gpu["iommu_group"], gpu["reset_method"]),
            ("10de:2c02", "gpu", "nouveau", "14", "flr bus"),
        )
        self.assertEqual(functions["0000:01:00.1"]["kind"], "audio")
        self.assertEqual(
            [m["bdf"] for m in gpu["group_members"]],
            ["0000:00:01.1", "0000:01:00.0", "0000:01:00.1"],
        )

    def test_a_function_with_no_driver_and_no_reset_method_says_so(self):
        self.sysfs.device("0000:01:00.0", "0x10de", "0x2c02", "0x030000", 14)
        gpu = self.inspect()["functions"][0]
        self.assertEqual((gpu["driver"], gpu["reset_method"]), ("", None))

    def test_an_empty_reset_method_is_reported_as_empty_not_missing(self):
        self.sysfs.device("0000:01:00.0", "0x10de", "0x2c02", "0x030000", 14, reset_method="")
        self.assertEqual(self.inspect()["functions"][0]["reset_method"], "")

    def test_a_kernel_with_the_iommu_off_has_no_groups_and_no_group_for_the_card(self):
        self.sysfs = FakeSysfs(self.root / "off", iommu=False)
        self.sysfs.card(group=None, driver="nouveau")
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--sysfs", str(self.root / "off"), "--cmdline-file", str(self.cmdline)],
            capture_output=True,
            text=True,
        )
        state = json.loads(result.stdout)
        self.assertEqual(state["iommu_group_count"], 0)
        self.assertEqual({f["iommu_group"] for f in state["functions"]}, {""})

    def test_other_vendors_are_not_reported(self):
        self.sysfs.stranger()
        self.assertEqual(self.inspect()["functions"], [])

    def test_a_host_with_no_pci_tree_reports_nothing_instead_of_failing(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--sysfs", str(self.root / "missing"), "--cmdline-file", str(self.root / "none")],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        state = json.loads(result.stdout)
        self.assertEqual((state["functions"], state["iommu_group_count"], state["cmdline"]), ([], 0, ""))


if __name__ == "__main__":
    unittest.main()
