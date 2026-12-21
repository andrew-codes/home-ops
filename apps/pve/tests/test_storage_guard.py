"""Unit tests for src/deploy/files/storage-guard.py, on a fake sysfs tree. Run with `python3 -m unittest discover -s apps/pve/tests`.

The intent comes from the storage port repair of the plan to keep pve-next's storage
port up: repair only a chip that fell off the bus (config space all ones, or the kernel
log line for its address), the way it was done by hand, at most three times, from an
identity learned off the NIC, with power saving turned off for the chip and its parent.
The tree has the shape of the real sysfs: /sys/class/net/<nic> and /sys/bus/pci/devices/<bdf>
are symlinks into /sys/devices/pci0000:00/<parent>/<bdf>, and a write to `remove` or
`rescan` changes the tree the way the kernel does.
"""

import contextlib
import io
import json
import os
import pathlib
import shutil
import tempfile
import unittest

from fake_storage_sysfs import HEALTHY, LOST, FakeHost, guard_module


class GuardTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        self.state_dir = str(self.root / "state")
        self.host = FakeHost(self.root)
        self.said = []

    def guard(self, host=None):
        guard = guard_module.Guard(host or self.host, "nic1", "vmbr1", self.state_dir)
        guard.say = self.said.append
        return guard

    def saved_identity(self):
        with open(self.state_dir + "/state.json") as handle:
            return json.load(handle)["identity"]

    def cycle(self, guard=None):
        guard = guard or self.guard()
        guard.cycle()
        return guard


class LearningTest(GuardTest):
    def test_learns_the_address_and_parent_port_from_the_nic(self):
        guard = self.cycle()
        identity = self.saved_identity()
        self.assertEqual(identity["bdf"], "0000:04:00.0")
        self.assertEqual(identity["parent"], "0000:00:02.1")
        self.assertEqual(guard.state_name, "ok")

    def test_learns_other_addresses_and_does_not_assume_this_machine_s(self):
        other = FakeHost(self.root / "other", bdf="0000:0a:00.0", parent="0000:00:1c.4")
        self.state_dir = str(self.root / "other-state")
        self.cycle(self.guard(other))
        identity = self.saved_identity()
        self.assertEqual((identity["bdf"], identity["parent"]), ("0000:0a:00.0", "0000:00:1c.4"))

    def test_refuses_a_nic_that_is_not_the_i226v(self):
        host = FakeHost(self.root / "wrong", chip_id=("0x8086", "0x15f3"))
        guard = self.cycle(self.guard(host))
        self.assertEqual(guard.state_name, "no_identity")
        self.assertEqual(host.destructive(), [])
        self.assertFalse(host.writes)

    def test_refuses_a_nic_that_is_not_in_the_bridge(self):
        host = FakeHost(self.root / "loose")
        os.unlink(str(host.port / host.bdf / "net" / "nic1" / "master"))
        guard = self.cycle(self.guard(host))
        self.assertEqual(guard.state_name, "no_identity")

    def test_does_not_learn_from_a_chip_that_is_already_gone(self):
        self.host.fall_off()
        guard = self.cycle()
        self.assertEqual(guard.state_name, "no_identity")
        self.assertEqual(self.host.destructive(), [])

    def test_a_chip_on_the_root_bus_has_no_parent_to_rescan(self):
        host = FakeHost(self.root / "root")
        real = os.path.realpath(host.sys_dir / "class" / "net" / "nic1" / "device")
        link = host.sys_dir / "class" / "net" / "nic1"
        os.unlink(str(link))
        moved = host.sys_dir / "devices" / "pci0000:00" / "0000:04:00.0"
        shutil.move(real, moved)
        link.symlink_to(moved / "net" / "nic1")
        guard = self.cycle(self.guard(host))
        self.assertEqual(guard.state_name, "no_identity")


class DetectionTest(GuardTest):
    def learned(self):
        self.cycle()
        self.host.writes.clear()

    def test_no_carrier_and_a_slow_link_are_never_repaired(self):
        self.learned()
        for carrier, speed in (("0", "-1"), ("1", "100")):
            (self.host.port / "0000:04:00.0" / "net" / "nic1" / "carrier").write_text(carrier)
            (self.host.port / "0000:04:00.0" / "net" / "nic1" / "speed").write_text(speed)
            guard = self.cycle()
            self.assertEqual(guard.state_name, "ok")
        self.assertEqual(self.host.destructive(), [])
        self.assertEqual(guard.state["repairs"], 0)

    def test_a_kernel_line_for_another_device_does_nothing(self):
        self.learned()
        self.host.kernel_log = "igc 0000:05:00.0: PCIe link lost, device now detached\n"
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_the_kernel_line_for_the_chip_triggers_a_repair_even_when_config_reads_fine(self):
        self.learned()
        self.host.kernel_log = "igc 0000:04:00.0: PCIe link lost, device now detached\n"
        guard = self.cycle()
        self.assertEqual(guard.state["repairs"], 1)
        self.assertEqual(len(self.host.destructive()), 2)

    def test_an_unrelated_kernel_line_for_the_chip_does_nothing(self):
        self.learned()
        self.host.kernel_log = "igc 0000:04:00.0: NIC Link is Down\n"
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_the_log_is_read_only_since_the_last_cycle(self):
        self.learned()
        self.host.commands.clear()
        self.cycle()
        since = [c for c in self.host.commands if c[0] == "journalctl"][0][-1]
        self.assertEqual(since, "@%d" % (self.host.clock - 0))

    def test_an_unreadable_config_space_is_reported_not_repaired(self):
        self.learned()
        os.chmod(self.host.port / "0000:04:00.0" / "config", 0)
        if os.access(self.host.port / "0000:04:00.0" / "config", os.R_OK):
            self.skipTest("running as root, permissions do not apply")
        guard = self.cycle()
        self.assertEqual(guard.state_name, "unreadable")
        self.assertEqual(self.host.destructive(), [])


class RepairTest(GuardTest):
    def drop(self):
        self.cycle()
        self.host.writes.clear()
        self.host.fall_off()

    def test_removes_the_chip_rescans_its_parent_and_puts_the_nic_back_in_the_bridge(self):
        self.drop()
        guard = self.cycle()
        self.assertEqual(self.host.destructive(), [
            ("bus/pci/devices/0000:04:00.0/remove", "1"),
            ("bus/pci/devices/0000:00:02.1/rescan", "1"),
        ])
        self.assertIn(["ip", "link", "set", "nic1", "master", "vmbr1"], self.host.commands)
        self.assertIn(["ip", "link", "set", "nic1", "up"], self.host.commands)
        self.assertEqual((guard.state["repairs"], guard.state["repairs_ok"], guard.state["last_repair_ok"]), (1, 1, 1))
        self.assertEqual(guard.state_name, "ok")

    def test_the_whole_bus_is_rescanned_only_when_the_parent_rescan_did_not_bring_it_back(self):
        self.drop()
        self.host.comes_back = "bus"
        guard = self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [
            "bus/pci/devices/0000:04:00.0/remove", "bus/pci/devices/0000:00:02.1/rescan", "bus/pci/rescan"])
        self.assertEqual(guard.state["repairs_ok"], 1)

    def test_a_repair_that_finds_no_carrier_still_counts_but_is_reported_unverified(self):
        self.drop()
        self.host.carrier = "0"
        guard = self.cycle()
        self.assertEqual((guard.state["repairs_ok"], guard.state["last_repair_ok"]), (1, 0))
        self.assertEqual(self.host.destructive().__len__(), 2)

    def test_stops_after_three_failed_tries_until_reset(self):
        self.drop()
        self.host.comes_back = "never"
        for _ in range(3):
            guard = self.cycle()
        self.assertEqual(guard.state_name, "halted")
        self.assertEqual(guard.state["repairs"], 3)
        written = len(self.host.writes)
        for _ in range(3):
            guard = self.cycle()
        self.assertEqual(len(self.host.writes), written)
        self.assertEqual(guard.state_name, "halted")
        # A new process, as after a restart or a reboot, stays halted too.
        self.assertEqual(self.cycle(self.guard()).state_name, "halted")

    def test_reset_lets_the_guard_act_again(self):
        self.drop()
        self.host.comes_back = "never"
        for _ in range(3):
            self.cycle()
        with contextlib.redirect_stdout(io.StringIO()):
            code = guard_module.main(["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", self.state_dir,
                                      "--sys-root", str(self.host.sys_dir), "reset"])
        self.assertEqual(code, 0)
        self.host.comes_back = "parent"
        before = len(self.host.destructive())
        guard = self.cycle(self.guard())
        self.assertGreater(len(self.host.destructive()), before)
        self.assertEqual((guard.state_name, guard.state["tries"]), ("ok", 0))

    def test_a_successful_repair_clears_earlier_failed_tries(self):
        self.drop()
        self.host.comes_back = "never"
        self.cycle()
        self.cycle()
        self.host.comes_back = "parent"
        guard = self.cycle()
        self.assertEqual(guard.state["tries"], 0)
        self.host.fall_off()
        guard = self.cycle()
        self.assertEqual(guard.state_name, "ok")
        self.assertEqual(guard.state["repairs"], 4)

    def test_a_different_port_coming_back_halts_without_touching_the_bridge(self):
        self.drop()
        original = self.host.make_chip

        def other_nic():
            original()
            (self.host.port / "0000:04:00.0" / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        self.host.make_chip = other_nic
        guard = self.cycle()
        self.assertEqual(guard.state_name, "halted")
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertNotIn(["ip", "link", "set", "nic1", "master", "vmbr1"], self.host.commands)

    def test_another_chip_at_the_learned_address_halts_before_any_write(self):
        self.cycle()
        self.host.writes.clear()
        self.host.fall_off()
        (self.host.port / "0000:04:00.0" / "device").write_text("0x15f3\n")
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.destructive(), [])

    def test_a_chip_that_moved_below_another_port_halts_before_any_write(self):
        self.cycle()
        self.host.writes.clear()
        other = self.host.sys_dir / "devices" / "pci0000:00" / "0000:00:02.2"
        shutil.move(str(self.host.port / "0000:04:00.0"), str(other / "0000:04:00.0"))
        link = self.host.sys_dir / "bus" / "pci" / "devices" / "0000:04:00.0"
        link.unlink()
        link.symlink_to(other / "0000:04:00.0")
        (other / "0000:04:00.0" / "config").write_bytes(LOST)
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.destructive(), [])


class PowerSavingTest(GuardTest):
    def test_reports_what_it_found_then_turns_off_the_chip_and_its_parent_only(self):
        said = self.said
        guard = self.cycle()
        found = [line for line in said if line.startswith("power saving found")]
        self.assertEqual(len(found), 2 * (len(guard_module.LINK_FILES) + 1))
        self.assertEqual(said.index(found[0]), min(said.index(line) for line in found))
        for device in ("0000:00:02.1", "0000:04:00.0"):
            for name in guard_module.LINK_FILES:
                self.assertEqual(self.host.file(device, "link/" + name), "0", device + name)
            self.assertEqual(self.host.file(device, "power/control"), "on")
        stranger = self.host.sys_dir / "devices" / "pci0000:00" / "0000:00:02.2"
        self.assertEqual((stranger / "link" / "l1_aspm").read_text().strip(), "1")
        self.assertEqual((stranger / "power" / "control").read_text().strip(), "auto")
        self.assertEqual(guard.state["found_power"][0]["value"], "1")

    def test_power_saving_is_off_again_after_a_repair(self):
        self.cycle()
        self.host.fall_off()
        self.cycle()
        for name in guard_module.LINK_FILES:
            self.assertEqual(self.host.file("0000:04:00.0", "link/" + name), "0")

    def test_a_link_without_aspm_files_is_not_an_error(self):
        host = FakeHost(self.root / "bare")
        shutil.rmtree(host.port / "link")
        shutil.rmtree(host.port / "0000:04:00.0" / "link")
        guard = self.cycle(self.guard(host))
        self.assertEqual(guard.state_name, "ok")
        self.assertEqual(guard.status()["power_saving_off"], True)

    def test_status_reports_power_saving_on_when_a_file_will_not_change(self):
        guard = self.cycle()
        (self.host.port / "link" / "l1_aspm").write_text("1\n")
        self.assertFalse(self.guard().status()["power_saving_off"])


class ReportTest(GuardTest):
    def test_metrics_carry_state_repair_count_and_heartbeat_last(self):
        guard = self.cycle()
        self.host.fall_off()
        guard = self.cycle()
        lines = guard.metrics("pve-test")
        labels = 'host="pve-test",nic="nic1"'
        self.assertIn('storage_guard_state{%s,state="ok"} 1' % labels, lines)
        self.assertIn('storage_guard_state{%s,state="halted"} 0' % labels, lines)
        self.assertIn("storage_guard_repairs_total{%s} 1" % labels, lines)
        self.assertIn("storage_guard_power_saving_items_on{%s} 0" % labels, lines)
        self.assertIn("storage_guard_link_speed_mbps{%s} 1000" % labels, lines)
        self.assertTrue(lines[-1].startswith("storage_guard_heartbeat_timestamp_seconds{%s} " % labels))

    def test_status_shows_the_firmware_version_without_the_pci_address(self):
        status = self.cycle().status()
        self.assertEqual(status["ethtool"], {"driver": "igc", "version": "6.14.11-2-pve", "firmware_version": "2.17, 0x80000308"})

    def test_the_status_command_prints_json_the_playbook_can_read(self):
        argv = ["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", self.state_dir, "--sys-root", str(self.host.sys_dir), "status"]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(guard_module.main(argv), 0)
        status = json.loads(out.getvalue())
        self.assertTrue(status["identity_known"])
        self.assertFalse(status["power_saving_off"])


if __name__ == "__main__":
    unittest.main()
