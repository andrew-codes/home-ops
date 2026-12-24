"""Tests of files/gpu-functions.py against fake sysfs trees. No host contact."""

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

from fake_sysfs import FakeSysfs
import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = APP / "src" / "provision" / "files" / "gpu-functions.py"

spec = importlib.util.spec_from_file_location("gpu_functions", SCRIPT)
gpu_functions = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu_functions)


def report(sysfs):
    return json.loads(
        subprocess.run(
            [sys.executable, str(SCRIPT), "--sysfs", str(sysfs)], capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL).stdout
    )


class GpuFunctionsTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.sysfs = FakeSysfs(self.dir.name)

    def test_a_card_bound_to_vfio_in_its_own_group_is_ready(self):
        self.sysfs.card()
        result = report(self.sysfs.root)
        self.assertEqual(result["problems"], [])
        gpu, audio = result["functions"]
        self.assertEqual((gpu["kind"], gpu["bdf"], gpu["id"]), ("gpu", "0000:01:00.0", "10de:2c02"))
        self.assertEqual((audio["kind"], audio["bdf"], audio["id"]), ("audio", "0000:01:00.1", "10de:22e9"))
        self.assertEqual(gpu["subsystem_id"], "1043:89f1")
        self.assertEqual((gpu["driver"], gpu["iommu_group"]), ("vfio-pci", "14"))

    def test_bridges_in_the_group_are_harmless(self):
        self.sysfs.card()
        self.sysfs.device("0000:00:01.1", "0x1022", "0x1633", "0x060400", 14, "pcieport")
        self.assertEqual(report(self.sysfs.root)["problems"], [])

    def test_another_device_in_the_group_is_reported(self):
        self.sysfs.card()
        self.sysfs.device("0000:02:00.0", "0x144d", "0xa80a", "0x010802", 14, "nvme")
        (problem,) = report(self.sysfs.root)["problems"]
        self.assertIn("shares IOMMU group 14 with 0000:02:00.0", problem)

    def test_a_host_driver_on_the_card_is_reported_for_each_function(self):
        self.sysfs.card(driver="nouveau")
        problems = report(self.sysfs.root)["problems"]
        self.assertEqual(len(problems), 2)
        self.assertTrue(all("not vfio-pci" in problem and "reboot" in problem for problem in problems))

    def test_an_unbound_function_is_reported_as_no_driver(self):
        self.sysfs.card(driver=None)
        self.assertIn("no driver", report(self.sysfs.root)["problems"][0])

    def test_no_nvidia_device_is_reported(self):
        self.sysfs.device("0000:00:02.0", "0x8086", "0x1234", "0x030000", 1, "i915")
        (problem,) = report(self.sysfs.root)["problems"]
        self.assertIn("No NVIDIA PCI function", problem)

    def test_a_missing_sysfs_is_the_same_as_no_device(self):
        self.assertEqual(gpu_functions.scan(self.dir.name + "/nowhere"), [])

    def test_a_function_without_an_iommu_group_says_the_iommu_is_off(self):
        directory = self.sysfs.root / "bus" / "pci" / "devices" / "0000:01:00.0"
        directory.mkdir()
        for name, value in (("vendor", "0x10de"), ("device", "0x2c02"), ("class", "0x030000")):
            (directory / name).write_text(value)
        problems = report(self.sysfs.root)["problems"]
        self.assertTrue(any("IOMMU is off" in problem for problem in problems))

    def test_two_cards_are_refused(self):
        self.sysfs.card()
        self.sysfs.device("0000:02:00.0", "0x10de", "0x2c02", "0x030000", 15, "vfio-pci")
        self.assertTrue(any("exactly one" in problem for problem in report(self.sysfs.root)["problems"]))


if __name__ == "__main__":
    unittest.main()
