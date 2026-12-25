"""Unit tests for src/deploy/files/storage-guard.py, on a fake sysfs tree. Run with `python3 -m unittest discover -s apps/pve/tests`.

The intent comes from the storage port repair of the plan to keep pve-next's storage
port up: repair only a chip that fell off the bus (config space all ones, or the kernel
log line for its address), the way it was done by hand (remove the chip, rescan its bus,
the whole bus only if it is still missing, put the port back into the bridge), at most
three times, from an identity learned off the NIC, with power saving turned off for the
chip and its parent port. The expected paths and values are typed here, not read from
the script, and the tree answers like the kernel (see fake_storage_sysfs.py).
"""

import contextlib
import http.server
import io
import json
import os
import pathlib
import shutil
import tempfile
import threading
import unittest
from unittest import mock

from fake_storage_sysfs import HEALTHY, LOST, FakeHost, guard_module
import leftovers

leftovers.begin()

CHIP_REMOVE = "bus/pci/devices/0000:04:00.0/remove"
BUS_RESCAN = "class/pci_bus/0000:04/rescan"
GLOBAL_RESCAN = "bus/pci/rescan"
MASTER = ["ip", "link", "set", "nic1", "master", "vmbr1"]
UP = ["ip", "link", "set", "nic1", "up"]
# netdev_err puts the interface name after the address.
LOG_LOST = "igc 0000:04:00.0 nic1: PCIe link lost, device now detached"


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

    def saved(self):
        with open(self.state_dir + "/state.json") as handle:
            return json.load(handle)

    def cycle(self, host=None):
        guard = self.guard(host)
        guard.cycle()
        return guard

    def learned(self):
        """A healthy first run: the chip is learned, power saving is off, the journal is marked."""
        self.host.log("random noise from the kernel")
        guard = self.cycle()
        self.host.writes.clear()
        self.host.commands.clear()
        return guard

    def drop(self):
        self.learned()
        self.host.fall_off()

    def main(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.object(guard_module, "Host", lambda root: self.host):
            code = guard_module.main(["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", self.state_dir,
                                      "--sys-root", str(self.host.sys_dir), *args])
        return code, out.getvalue()


class LearningTest(GuardTest):
    def test_learns_the_address_parent_port_and_bus_from_the_nic(self):
        guard = self.cycle()
        identity = self.saved()["identity"]
        self.assertEqual((identity["bdf"], identity["parent"], identity["bus"]), ("0000:04:00.0", "0000:00:02.1", "0000:04"))
        self.assertEqual(guard.state_name, "ok")

    def test_learns_other_addresses_and_does_not_assume_this_machine_s(self):
        other = FakeHost(self.root / "other", bdf="0000:0a:00.0", parent="0000:00:1c.4")
        self.state_dir = str(self.root / "other-state")
        self.cycle(other)
        identity = self.saved()["identity"]
        self.assertEqual((identity["bdf"], identity["parent"], identity["bus"]), ("0000:0a:00.0", "0000:00:1c.4", "0000:0a"))

    def test_refuses_a_nic_that_is_not_the_i226v(self):
        host = FakeHost(self.root / "wrong", chip_id=("0x8086", "0x15f3"))
        guard = self.cycle(host)
        self.assertEqual(guard.state_name, "no_identity")
        self.assertFalse(host.writes)

    def test_refuses_a_nic_that_is_not_in_the_bridge(self):
        host = FakeHost(self.root / "loose")
        os.unlink(str(host.chip_dir / "net" / "nic1" / "master"))
        self.assertEqual(self.cycle(host).state_name, "no_identity")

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
        self.assertEqual(self.cycle(host).state_name, "no_identity")

    def test_refuses_a_bus_that_is_not_below_the_parent_port(self):
        host = FakeHost(self.root / "badbus")
        os.unlink(str(host.sys_dir / "class" / "pci_bus" / "0000:04" / "device"))
        (host.sys_dir / "class" / "pci_bus" / "0000:04" / "device").symlink_to(host.other)
        self.assertEqual(self.cycle(host).state_name, "no_identity")


class DetectionTest(GuardTest):
    def test_no_carrier_and_a_slow_link_are_never_repaired(self):
        self.learned()
        for carrier, speed in (("0", "-1"), ("1", "100")):
            (self.host.chip_dir / "net" / "nic1" / "carrier").write_text(carrier)
            (self.host.chip_dir / "net" / "nic1" / "speed").write_text(speed)
            guard = self.cycle()
            self.assertEqual(guard.state_name, "ok")
        self.assertEqual(self.host.destructive(), [])
        self.assertEqual(guard.state["repairs"], 0)

    def test_a_kernel_line_for_another_device_does_nothing(self):
        self.learned()
        self.host.log("igc 0000:05:00.0: PCIe link lost, device now detached")
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_an_unrelated_kernel_line_for_the_chip_does_nothing(self):
        self.learned()
        self.host.log("igc 0000:04:00.0: NIC Link is Down")
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_the_kernel_line_for_the_chip_triggers_a_repair_even_when_config_reads_fine(self):
        self.learned()
        self.host.log(LOG_LOST)
        guard = self.cycle()
        self.assertEqual(guard.state["repairs"], 1)
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])

    def test_a_kernel_line_is_read_once(self):
        self.learned()
        self.host.log(LOG_LOST)
        self.cycle()
        self.cycle()
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 1)

    def test_a_failed_journal_read_does_not_lose_the_line(self):
        self.learned()
        self.host.log(LOG_LOST)
        self.host.journal_fails = True
        self.cycle()
        self.assertEqual(self.host.destructive(), [])
        self.host.journal_fails = False
        self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])

    def test_a_line_written_after_a_repair_began_is_a_new_fault(self):
        self.drop()
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 1)
        self.host.clock += 5
        self.host.log(LOG_LOST)
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 2)

    def test_a_line_from_before_the_last_repair_belongs_to_that_repair(self):
        self.learned()
        self.host.log(LOG_LOST)  # logged at the fake clock's current second
        self.host.journal_fails = True
        self.host.fall_off()
        self.cycle()
        self.host.journal_fails = False
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 1)

    def test_a_missing_chip_with_no_fault_seen_is_not_repaired(self):
        self.learned()
        shutil.rmtree(self.host.chip_dir)
        os.unlink(str(self.host.sys_dir / "bus" / "pci" / "devices" / "0000:04:00.0"))
        guard = self.cycle()
        self.assertEqual(guard.state_name, "unreadable")
        self.assertEqual(self.host.destructive(), [])

    def test_an_unreadable_config_space_is_reported_not_repaired(self):
        self.learned()
        os.chmod(self.host.chip_dir / "config", 0)
        if os.access(self.host.chip_dir / "config", os.R_OK):
            self.skipTest("running as root, permissions do not apply")
        guard = self.cycle()
        self.assertEqual(guard.state_name, "unreadable")
        self.assertEqual(self.host.destructive(), [])


class RepairTest(GuardTest):
    def test_removes_the_chip_rescans_its_bus_and_puts_the_nic_back_in_the_bridge_in_order(self):
        self.drop()
        guard = self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])
        self.assertEqual([c for c in self.host.commands if c[0] == "ip"], [MASTER, UP])
        self.assertEqual((guard.state["repairs"], guard.state["repairs_ok"], guard.state["last_repair_ok"]), (1, 1, 1))
        self.assertEqual(guard.state_name, "ok")
        self.assertIsNone(self.saved()["fault"])

    def test_the_parent_port_s_own_rescan_file_is_never_written(self):
        self.drop()
        self.cycle()
        self.assertNotIn("bus/pci/devices/0000:00:02.1/rescan", [w[0] for w in self.host.writes])

    def test_the_whole_bus_is_rescanned_only_when_the_bus_rescan_did_not_bring_it_back(self):
        self.drop()
        self.host.comes_back = "global"
        guard = self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN, GLOBAL_RESCAN])
        self.assertEqual(guard.state["repairs_ok"], 1)

    def test_a_chip_that_returns_late_is_waited_for_within_the_budget(self):
        self.drop()
        self.host.return_delay = 6
        started = self.host.clock
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 1)
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])
        self.assertLessEqual(self.host.clock - started, 45)

    def test_a_chip_that_never_returns_is_given_up_on_within_the_budget(self):
        self.drop()
        self.host.comes_back = "never"
        started = self.host.clock
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)
        self.assertLessEqual(self.host.clock - started, 45)

    def test_a_repair_with_no_carrier_still_counts_but_is_reported_unverified(self):
        self.drop()
        self.host.carrier = "0"
        guard = self.cycle()
        self.assertEqual((guard.state["repairs_ok"], guard.state["last_repair_ok"]), (1, 0))

    def test_a_failed_remove_write_fails_the_try(self):
        self.drop()
        self.host.fail_writes = {"remove"}
        guard = self.cycle()
        self.assertEqual((guard.state["repairs_ok"], guard.state["tries"]), (0, 1))
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE])

    def test_a_bridge_failure_after_the_chip_is_back_is_finished_without_another_pci_reset(self):
        self.drop()
        self.host.fail_commands = {"master"}
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)
        self.assertIsNotNone(self.saved()["fault"])
        pci_writes = len(self.host.destructive())
        self.host.fail_commands = set()
        guard = self.cycle()
        self.assertEqual(len(self.host.destructive()), pci_writes)
        self.assertEqual((guard.state["repairs_ok"], guard.state_name), (1, "ok"))
        self.assertIn(MASTER, self.host.commands)
        self.assertIsNone(self.saved()["fault"])

    def test_carrier_and_speed_alone_never_start_a_pci_write_after_a_finished_repair(self):
        self.drop()
        self.cycle()
        self.host.writes.clear()
        (self.host.chip_dir / "net" / "nic1" / "carrier").write_text("0")
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_a_chip_that_drops_again_during_restore_starts_the_repair_over(self):
        self.drop()
        self.host.fail_commands = {"master"}
        self.cycle()
        self.host.fail_commands = set()
        self.host.fall_off()
        self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()].count(CHIP_REMOVE), 2)
        self.assertEqual(self.saved()["repairs_ok"], 1)

    def test_an_interrupted_repair_is_counted_and_resumed(self):
        self.drop()
        original = self.host.write

        def die_on_rescan(path, value):
            if path.endswith("rescan"):
                raise KeyboardInterrupt("killed")
            return original(path, value)
        self.host.write = die_on_rescan
        with self.assertRaises(KeyboardInterrupt):
            self.cycle()
        saved = self.saved()
        self.assertEqual((saved["tries"], saved["repairs"], saved["fault"] is not None), (1, 1, True))
        self.host.write = original
        self.host.writes.clear()
        guard = self.cycle()
        self.assertNotIn(CHIP_REMOVE, [w[0] for w in self.host.writes])
        self.assertEqual((guard.state["repairs_ok"], guard.state["repairs"]), (1, 2))

    def test_stops_after_three_failed_tries_until_reset_even_after_restarts(self):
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
        self.assertEqual(self.saved()["halted"]["reason"], "tries")

    def test_a_damaged_state_file_halts_instead_of_starting_over(self):
        self.drop()
        pathlib.Path(self.state_dir, "state.json").write_text("{not json")
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "state")
        self.assertEqual(self.host.destructive(), [])

    def test_reset_lets_the_guard_act_again(self):
        self.drop()
        self.host.comes_back = "never"
        for _ in range(3):
            self.cycle()
        code, _ = self.main("reset")
        self.assertEqual(code, 0)
        self.host.comes_back = "bus"
        before = len(self.host.destructive())
        guard = self.cycle()
        self.assertGreater(len(self.host.destructive()), before)
        self.assertEqual((guard.state_name, guard.state["tries"]), ("ok", 0))

    def test_a_successful_repair_clears_earlier_failed_tries(self):
        self.drop()
        self.host.comes_back = "never"
        self.cycle()
        self.cycle()
        self.host.comes_back = "bus"
        guard = self.cycle()
        self.assertEqual(guard.state["tries"], 0)
        self.host.fall_off()
        guard = self.cycle()
        self.assertEqual((guard.state_name, guard.state["repairs"]), ("ok", 4))

    def test_a_different_port_coming_back_halts_without_touching_the_bridge(self):
        self.drop()
        original = self.host.make_chip

        def other_nic():
            original()
            (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        self.host.make_chip = other_nic
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertNotIn(MASTER, self.host.commands)

    def test_another_chip_at_the_learned_address_halts_before_any_write(self):
        self.drop()
        (self.host.chip_dir / "device").write_text("0x15f3\n")
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.writes, [])

    def test_another_i226v_with_another_hardware_address_halts_before_any_write(self):
        self.learned()
        (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.writes, [])

    def test_a_chip_that_moved_below_another_port_halts_before_any_write(self):
        self.learned()
        moved = self.host.other / "0000:04:00.0"
        shutil.move(str(self.host.chip_dir), str(moved))
        link = self.host.sys_dir / "bus" / "pci" / "devices" / "0000:04:00.0"
        link.unlink()
        link.symlink_to(moved)
        (moved / "config").write_bytes(LOST)
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.writes, [])

    def test_a_parent_port_that_is_gone_halts_before_any_write(self):
        self.learned()
        shutil.rmtree(self.host.chip_dir)
        os.unlink(str(self.host.sys_dir / "bus" / "pci" / "devices" / "0000:04:00.0"))
        os.unlink(str(self.host.sys_dir / "bus" / "pci" / "devices" / "0000:00:02.1"))
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.writes, [])


class PowerSavingTest(GuardTest):
    FOUND = ["power saving found: %s %s = %s (will be %s)" % (device, name, value, wanted)
             for device in ("0000:04:00.0", "0000:00:02.1")
             for name, value, wanted in (
                 ("link/l0s_aspm", "1", "0"), ("link/l1_aspm", "1", "0"), ("link/l1_1_aspm", "1", "0"),
                 ("link/l1_2_aspm", "1", "0"), ("link/l1_1_pcipm", "1", "0"), ("link/l1_2_pcipm", "1", "0"),
                 ("link/clkpm", "1", "0"), ("power/control", "auto", "on"))]

    def test_reports_what_it_found_before_writing_then_turns_off_the_chip_and_its_parent_only(self):
        seen = []
        guard = self.guard()
        guard.say = lambda message: seen.append((message, len(self.host.writes)))
        guard.cycle()
        found = [(m, n) for m, n in seen if m.startswith("power saving found")]
        self.assertEqual([m for m, _ in found], self.FOUND)
        self.assertEqual({n for _, n in found}, {0})
        for device in ("0000:04:00.0", "0000:00:02.1"):
            for name in ("l0s_aspm", "l1_aspm", "l1_1_aspm", "l1_2_aspm", "l1_1_pcipm", "l1_2_pcipm", "clkpm"):
                self.assertEqual(self.host.file(device, "link/" + name), "0", device + name)
            self.assertEqual(self.host.file(device, "power/control"), "on")
        stranger = self.host.other
        self.assertEqual((stranger / "link" / "l1_aspm").read_text().strip(), "1")
        self.assertEqual((stranger / "power" / "control").read_text().strip(), "auto")
        self.assertEqual({w[0].split("/")[3] for w in self.host.writes}, {"0000:04:00.0", "0000:00:02.1"})
        self.assertEqual(guard.state["found_power"][0]["value"], "1")

    def test_power_saving_is_off_again_after_a_repair(self):
        self.drop()
        self.cycle()
        self.assertEqual(self.host.file("0000:04:00.0", "link/l1_aspm"), "0")
        self.assertEqual(self.host.file("0000:04:00.0", "power/control"), "on")

    def test_power_saving_is_applied_again_after_a_reboot_and_not_again_in_the_same_boot(self):
        self.learned()
        (self.host.chip_dir / "link" / "l1_aspm").write_text("1\n")
        self.cycle()
        self.assertEqual(self.host.writes, [])
        self.host.boot = "boot-2"
        self.cycle()
        self.assertEqual(self.host.file("0000:04:00.0", "link/l1_aspm"), "0")

    def test_a_failed_write_is_tried_again_on_the_next_run(self):
        self.host.fail_writes = {"0000:04:00.0/link/l1_aspm"}
        self.cycle()
        self.assertEqual(self.host.file("0000:04:00.0", "link/l1_aspm"), "1")
        self.assertFalse(self.main("status")[0])
        self.assertFalse(json.loads(self.main("status")[1])["power_saving_off"])
        self.host.fail_writes = set()
        self.cycle()
        self.assertEqual(self.host.file("0000:04:00.0", "link/l1_aspm"), "0")
        self.assertTrue(json.loads(self.main("status")[1])["power_saving_off"])

    def test_a_missing_runtime_power_control_is_unknown_not_off(self):
        self.cycle()
        os.unlink(str(self.host.chip_dir / "power" / "control"))
        status = json.loads(self.main("status")[1])
        self.assertFalse(status["power_saving_off"])
        self.assertTrue(status["power_saving_unknown"])
        lines = self.guard().metrics("pve-test")
        self.assertIn('storage_guard_power_saving_unknown{host="pve-test",nic="nic1"} 1', lines)

    def test_a_link_without_aspm_files_is_off_when_runtime_power_is_on(self):
        host = FakeHost(self.root / "bare")
        shutil.rmtree(host.port / "link")
        shutil.rmtree(host.chip_dir / "link")
        guard = self.cycle(host)
        self.assertEqual(guard.state_name, "ok")
        self.assertTrue(guard.status()["power_saving_off"])

    def test_the_power_command_leaves_an_unverified_chip_alone(self):
        self.learned()
        (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        (self.host.chip_dir / "link" / "l1_aspm").write_text("1\n")
        code, _ = self.main("power")
        self.assertEqual(code, 1)
        self.assertEqual(self.host.writes, [])


class ReportTest(GuardTest):
    def test_metrics_carry_state_repair_count_event_and_heartbeat_last(self):
        self.drop()
        guard = self.cycle()
        lines = guard.metrics("pve-test")
        labels = 'host="pve-test",nic="nic1"'
        self.assertIn('storage_guard_state{%s,state="ok"} 1' % labels, lines)
        self.assertIn('storage_guard_state{%s,state="halted"} 0' % labels, lines)
        self.assertIn("storage_guard_repairs_total{%s} 1" % labels, lines)
        self.assertIn("storage_guard_power_saving_items_on{%s} 0" % labels, lines)
        self.assertIn("storage_guard_link_speed_mbps{%s} 1000" % labels, lines)
        self.assertIn('storage_guard_repair_event{%s,repair="%d"} 1' % (labels, guard.state["last_repair"]), lines)
        self.assertTrue(lines[-1].startswith("storage_guard_heartbeat_timestamp_seconds{%s} " % labels))

    def test_the_repair_event_stops_being_pushed_after_half_an_hour(self):
        self.drop()
        guard = self.cycle()
        self.host.clock += 1801
        self.assertFalse([line for line in guard.metrics("pve-test") if "repair_event" in line])

    def test_two_repairs_inside_one_metrics_outage_are_both_still_pushed(self):
        self.drop()
        first = self.cycle().state["last_repair"]
        self.host.clock += 600
        self.host.fall_off()
        guard = self.cycle()
        events = [line for line in guard.metrics("pve-test") if "repair_event" in line]
        self.assertEqual(len(events), 2)
        self.assertIn('repair="%d"' % first, events[0])
        self.assertIn('repair="%d"' % guard.state["last_repair"], events[1])

    def test_status_shows_the_firmware_version_without_the_pci_address(self):
        status = self.cycle().status()
        self.assertEqual(status["ethtool"], {"driver": "igc", "version": "6.14.11-2-pve", "firmware_version": "2.17, 0x80000308"})
        self.assertNotIn("0000:04:00.0", json.dumps(status["ethtool"]))

    def test_the_status_command_prints_json_the_playbook_can_read(self):
        self.cycle()
        code, out = self.main("status")
        self.assertEqual(code, 0)
        status = json.loads(out)
        self.assertTrue(status["identity_known"])
        self.assertTrue(status["power_saving_off"])

    def test_an_operator_command_waits_for_a_run_in_progress_and_fails_when_it_cannot_get_the_lock(self):
        import fcntl
        os.makedirs(self.state_dir, exist_ok=True)
        with open(os.path.join(self.state_dir, "lock"), "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            with mock.patch.object(guard_module, "OPERATOR_LOCK_WAIT", 0.2):
                code, out = self.main("status")
                self.assertEqual((code, out), (1, ""))
                self.assertEqual(self.main("power")[0], 1)
                self.assertEqual(self.main("run")[0], 0)  # the timer's run just skips

    def test_the_run_command_posts_the_metrics_to_the_url(self):
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(handler):
                received.append((handler.path, handler.rfile.read(int(handler.headers["Content-Length"])).decode()))
                handler.send_response(204)
                handler.end_headers()

            def log_message(handler, *args):
                pass
        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        code, _ = self.main("run", "http://127.0.0.1:%d/api/v1/import/prometheus" % server.server_port)
        self.assertEqual(code, 0)
        path, body = received[0]
        self.assertEqual(path, "/api/v1/import/prometheus")
        lines = body.strip().split("\n")
        self.assertTrue(lines[-1].startswith("storage_guard_heartbeat_timestamp_seconds{"))
        self.assertTrue(any(line.startswith('storage_guard_state{') and 'state="ok"' in line and line.endswith(" 1") for line in lines))

    def test_a_metrics_outage_does_not_stop_the_run(self):
        self.learned()
        code, _ = self.main("run", "http://127.0.0.1:9/unreachable")
        self.assertEqual(code, 0)


class ReviewRoundTwoTest(GuardTest):
    """Limits the guard keeps under interruption, ambiguity and a short time budget."""

    def test_an_interruption_during_the_third_try_does_not_allow_a_fourth(self):
        self.drop()
        self.host.comes_back = "never"
        self.cycle()
        self.cycle()
        original = self.host.write

        def die(path, value):
            if path.endswith("rescan"):
                raise KeyboardInterrupt("killed")
            return original(path, value)
        self.host.write = die
        with self.assertRaises(KeyboardInterrupt):
            self.cycle()
        self.assertEqual(self.saved()["tries"], 3)
        self.host.write = original
        self.host.writes.clear()
        guard = self.cycle()
        self.assertEqual(self.host.writes, [])
        self.assertEqual(guard.state["halted"]["reason"], "tries")

    def test_a_state_file_with_wrong_types_halts_the_guard(self):
        self.drop()
        for broken in ({"tries": "0"}, {"fault": {"reason": 5, "since": 0}}, {"events": "x"}, {"identity": {"bdf": 1}}):
            state = self.saved()
            state.update(broken)
            pathlib.Path(self.state_dir, "state.json").write_text(json.dumps(state))
            guard = self.cycle()
            self.assertEqual(guard.state["halted"]["reason"], "state", broken)
            self.assertEqual(self.host.destructive(), [])

    def test_forgetting_the_identity_discards_the_old_chip_s_fault_and_power_record(self):
        self.drop()
        self.host.comes_back = "never"
        self.cycle()
        self.assertIsNotNone(self.saved()["fault"])
        fresh = FakeHost(self.root / "newchip")
        self.main("reset", "--forget-identity")
        saved = self.saved()
        self.assertEqual((saved["identity"], saved["fault"], saved["power"], saved["found_power"]), (None, None, None, None))
        guard = self.cycle(fresh)
        self.assertEqual(fresh.destructive(), [])
        self.assertEqual(guard.state_name, "ok")

    def test_reset_of_the_same_chip_keeps_the_restore_phase_of_its_fault(self):
        self.drop()
        self.host.fail_commands = {"master"}
        for _ in range(3):
            self.cycle()
        self.assertEqual(self.saved()["halted"]["reason"], "tries")
        self.host.fail_commands = set()
        self.main("reset")
        self.host.writes.clear()
        guard = self.cycle()
        self.assertEqual(self.host.destructive(), [])
        self.assertEqual(guard.state_name, "ok")

    def test_a_network_name_reused_by_another_device_halts_even_when_the_chip_is_gone(self):
        self.learned()
        shutil.rmtree(self.host.chip_dir)
        os.unlink(str(self.host.sys_dir / "bus" / "pci" / "devices" / "0000:04:00.0"))
        os.unlink(str(self.host.sys_dir / "class" / "net" / "nic1"))
        other = self.host.other / "0000:05:00.0"
        (other / "net" / "nic1").mkdir(parents=True)
        (other / "net" / "nic1" / "device").symlink_to(other)
        (self.host.sys_dir / "class" / "net" / "nic1").symlink_to(other / "net" / "nic1")
        self.host.log(LOG_LOST)
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.writes, [])

    def test_a_logged_loss_with_the_network_port_missing_is_not_acted_on(self):
        self.learned()
        shutil.rmtree(self.host.chip_dir / "net")
        os.unlink(str(self.host.sys_dir / "class" / "net" / "nic1"))
        self.host.log(LOG_LOST)
        guard = self.cycle()
        self.assertEqual(guard.state_name, "unreadable")
        self.assertEqual(self.host.destructive(), [])

    def test_a_chip_that_is_present_but_not_answering_is_not_given_a_whole_bus_rescan(self):
        self.drop()
        original = self.host.write

        def comes_back_mute(path, value):
            done = original(path, value)
            if path.endswith("pci_bus/0000:04/rescan"):
                self.host.fall_off()
            return done
        self.host.write = comes_back_mute
        guard = self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])
        self.assertEqual(guard.state["repairs_ok"], 0)

    def test_the_first_record_after_an_empty_journal_is_a_new_fault(self):
        guard = self.cycle()  # the journal is empty at the first run
        self.assertEqual(guard.state["journal_cursor"], None)
        self.host.clock += 5
        self.host.log(LOG_LOST)
        self.host.writes.clear()
        guard = self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])

    def test_the_first_record_after_a_reset_is_a_new_fault(self):
        self.learned()
        self.main("reset")
        self.host.clock += 5
        self.host.log(LOG_LOST)
        self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])

    def test_a_line_for_a_longer_address_does_not_match_the_chip(self):
        self.learned()
        self.host.log("igc 10000:04:00.0: PCIe link lost, device now detached")
        self.host.log("igc 0000:04:00.01: PCIe link lost, device now detached")
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_a_bridge_step_that_reports_success_but_did_not_happen_keeps_the_repair_pending(self):
        self.drop()
        self.host.ip_noop = True
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)
        self.assertIsNotNone(self.saved()["fault"])
        self.host.ip_noop = False
        guard = self.cycle()
        self.assertEqual((guard.state["repairs_ok"], guard.state_name), (1, "ok"))

    def test_a_slow_command_ends_the_try_at_the_budget_and_gets_only_the_time_left(self):
        self.drop()
        self.host.ip_delay = 50
        started = self.host.clock
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)
        self.assertIsNotNone(self.saved()["fault"])
        self.assertLessEqual(self.host.clock - started, 45 + 50)
        self.assertLessEqual(max(self.host.timeouts), 10)
        self.assertEqual(self.host.commands.count(UP), 0)

    def test_power_that_cannot_be_read_back_is_unknown_not_off(self):
        self.cycle()
        target = self.host.chip_dir / "link" / "l1_aspm"
        os.chmod(target, 0)
        if os.access(target, os.R_OK):
            self.skipTest("running as root, permissions do not apply")
        status = self.guard().status()
        self.assertTrue(status["power_saving_unknown"])
        self.assertFalse(status["power_saving_off"])

    def test_status_does_not_report_power_off_for_an_unconfirmed_chip(self):
        self.cycle()
        (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        status = self.guard().status()
        self.assertFalse(status["identity_confirmed"])
        self.assertFalse(status["power_saving_off"])

    def test_status_says_what_the_chip_does(self):
        self.cycle()
        self.assertEqual(self.guard().status()["chip"], "answering")
        self.host.fall_off()
        self.assertEqual(self.guard().status()["chip"], "all-ones")

    def test_status_tells_a_lost_chip_that_is_the_learned_one_from_one_that_is_not(self):
        self.cycle()
        self.host.fall_off()
        status = self.guard().status()
        self.assertEqual((status["chip"], status["topology"], status["identity_confirmed"]), ("all-ones", "match", False))
        (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        self.assertEqual(self.guard().status()["topology"], "mismatch")

    def test_status_is_unusable_when_the_identity_changes_while_the_chip_is_read(self):
        self.cycle()
        guard = self.guard()
        original = guard.lost_on_bus

        reads = []

        def lost_on_bus(bdf):
            result = original(bdf)
            reads.append(bdf)
            if len(reads) == 1:  # the first reading, after its topology read and before the second
                (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
            return result
        guard.lost_on_bus = lost_on_bus
        status = guard.status()
        self.assertEqual((status["topology"], status["chip"]), ("changing", "unknown"))
        self.assertFalse(status["identity_confirmed"])
        self.assertFalse(status["power_saving_off"])
        self.assertTrue(status["power_saving_unknown"])

    def test_status_is_unusable_when_the_slow_read_answers_and_the_current_read_is_all_ones(self):
        self.cycle()
        guard = self.guard()
        guard.lost_on_bus = lambda bdf: False
        guard.lost_now = lambda bdf: True
        status = guard.status()
        self.assertEqual((status["topology"], status["chip"]), ("changing", "unknown"))
        self.assertFalse(status["identity_confirmed"])
        self.assertFalse(status["power_saving_off"])
        self.assertTrue(status["power_saving_unknown"])

    def test_status_says_gone_for_a_chip_that_is_absent_below_the_learned_parent(self):
        self.cycle()
        self.host.fall_off()
        self.host.write(str(self.host.sys_dir / "bus" / "pci" / "devices" / self.host.bdf / "remove"), "1")
        status = self.guard().status()
        self.assertEqual((status["chip"], status["topology"]), ("missing", "gone"))

    def test_a_saved_fault_cannot_remove_a_chip_whose_network_port_is_missing(self):
        self.drop()
        self.host.fail_writes = {"remove"}
        self.cycle()
        self.assertIsNotNone(self.saved()["fault"])
        self.host.fail_writes = set()
        shutil.rmtree(self.host.chip_dir / "net")
        os.unlink(str(self.host.sys_dir / "class" / "net" / "nic1"))
        self.host.writes.clear()
        self.cycle()
        self.assertNotIn(CHIP_REMOVE, [w[0] for w in self.host.writes])

    def test_a_network_name_that_is_not_a_pci_port_is_not_the_learned_one(self):
        self.learned()
        shutil.rmtree(self.host.chip_dir)
        os.unlink(str(self.host.sys_dir / "bus" / "pci" / "devices" / "0000:04:00.0"))
        os.unlink(str(self.host.sys_dir / "class" / "net" / "nic1"))
        virtual = self.host.sys_dir / "devices" / "virtual" / "net" / "nic1"
        virtual.mkdir(parents=True)
        (self.host.sys_dir / "class" / "net" / "nic1").symlink_to(virtual)
        self.host.log(LOG_LOST)
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(self.host.writes, [])

    def test_a_loss_line_after_a_failed_first_journal_read_is_still_a_new_fault(self):
        self.host.journal_fails = True
        self.cycle()  # learns while journalctl fails
        self.host.journal_fails = False
        self.host.log(LOG_LOST)
        self.host.writes.clear()
        self.cycle()
        self.assertEqual([w[0] for w in self.host.destructive()], [CHIP_REMOVE, BUS_RESCAN])

    def test_a_line_from_another_device_that_names_the_chip_does_not_match(self):
        self.learned()
        self.host.log("igc 0000:05:00.0: reset after PCIe link lost on 0000:04:00.0")
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_a_saved_fault_without_a_try_count_halts_the_guard(self):
        self.drop()
        self.host.fail_writes = {"remove"}
        self.cycle()
        state = self.saved()
        del state["tries"]
        pathlib.Path(self.state_dir, "state.json").write_text(json.dumps(state))
        self.host.fail_writes = set()
        self.host.writes.clear()
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "state")
        self.assertEqual(self.host.writes, [])

    def test_a_bridge_that_is_gone_when_the_repair_is_checked_keeps_the_fault(self):
        self.drop()
        self.host.unbridge_on_up = True
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)
        self.assertIsNotNone(self.saved()["fault"])

    def test_a_command_started_late_in_the_budget_gets_only_the_time_left(self):
        self.drop()
        self.host.ip_delay = 9
        with mock.patch.object(guard_module, "REPAIR_BUDGET", 15):
            self.cycle()
        self.assertEqual([c[3:5] for c in self.host.commands if c[0] == "ip"][-1], ["nic1", "up"])
        self.assertLessEqual(self.host.timeouts[-1], 5)

    def test_status_does_not_say_power_is_off_for_a_chip_that_reads_all_ones(self):
        self.cycle()
        self.host.fall_off()
        self.assertFalse(self.guard().status()["power_saving_off"])

    def test_metrics_report_power_unknown_when_the_chip_is_not_the_learned_one(self):
        self.cycle()
        (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
        lines = self.guard().metrics("pve-test")
        self.assertIn('storage_guard_power_saving_unknown{host="pve-test",nic="nic1"} 1', lines)


class HostChangesTest(GuardTest):
    """What the guard reads and writes when the host is not as the last run left it."""

    def test_the_log_line_without_an_interface_name_also_counts(self):
        self.learned()
        self.host.log("igc 0000:04:00.0: PCIe link lost, device now detached")
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 1)

    def test_a_saved_fault_does_not_remove_a_chip_that_recovered_by_itself(self):
        self.drop()
        self.host.fail_commands = {"master"}
        self.cycle()
        self.assertIsNotNone(self.saved()["fault"])
        self.host.fail_commands = set()
        self.host.writes.clear()
        self.cycle()
        self.assertEqual(self.host.destructive(), [])
        self.assertEqual(self.saved()["repairs_ok"], 1)

    def test_a_repair_is_not_finished_while_the_port_is_administratively_down(self):
        self.drop()
        original = self.host.run
        self.host.run = lambda argv, timeout=10: (0, "") if argv == UP else original(argv, timeout)
        guard = self.cycle()
        self.assertEqual((guard.state["repairs_ok"], guard.state["tries"]), (0, 1))
        self.assertIsNotNone(self.saved()["fault"])

    def test_the_port_is_not_set_up_after_another_chip_took_its_name(self):
        self.drop()
        original = self.host.run

        def change_address_after_master(argv, timeout=10):
            result = original(argv, timeout)
            if argv == MASTER:
                (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
            return result
        self.host.run = change_address_after_master
        guard = self.cycle()
        self.assertNotIn(UP, self.host.commands)
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")


    def test_a_config_read_error_during_a_resumed_repair_does_not_remove_the_chip(self):
        self.drop()
        self.host.fail_commands = {"master"}
        self.cycle()
        self.host.fail_commands = set()
        self.host.writes.clear()
        os.unlink(str(self.host.chip_dir / "config"))
        self.cycle()
        self.assertEqual(self.host.destructive(), [])

    def test_a_message_that_only_mentions_the_loss_is_not_a_loss(self):
        self.learned()
        self.host.log("igc 0000:04:00.0 nic1: reset after PCIe link lost earlier")
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 0)

    def test_a_repair_is_not_finished_when_the_port_changes_after_the_last_write(self):
        self.drop()
        original = self.host.run

        def change_address_after_up(argv, timeout=10):
            result = original(argv, timeout)
            if argv == UP:
                (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
            return result
        self.host.run = change_address_after_up
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)
        self.assertIsNotNone(self.saved()["fault"])

    def test_power_writes_stop_when_the_chip_changes_between_two_writes(self):
        self.learned()
        self.host.boot = "boot-2"
        for name in ("l1_aspm", "l1_2_aspm"):
            (self.host.chip_dir / "link" / name).write_text("1\n")
        original = self.host.write
        changed = []

        def change_address_on_first_write(path, value):
            if not changed:
                changed.append(path)
                (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
            return original(path, value)
        self.host.write = change_address_on_first_write
        guard = self.cycle()
        self.assertEqual(guard.state["halted"]["reason"], "identity_mismatch")
        self.assertEqual(len([w for w in self.host.writes if "/link/" in w[0] or "/power/" in w[0]]), 1)


    def test_only_the_igc_loss_payload_of_the_learned_chip_counts(self):
        self.learned()
        for message in ("igc 0000:04:00.0 nic1: PCIe link lost counter reset",
                        "e1000e 0000:04:00.0 nic1: PCIe link lost, device now detached",
                        "igc 0000:04:00.0 nic1: PCIe link lost, device now detached again"):
            self.host.log(message)
        self.cycle()
        self.assertEqual(self.saved()["repairs"], 0)

    def test_power_writes_stop_when_the_chip_stops_answering_between_two_writes(self):
        self.learned()
        self.host.boot = "boot-2"
        for name in ("l1_aspm", "l1_2_aspm"):
            (self.host.chip_dir / "link" / name).write_text("1\n")
        original = self.host.write
        writes = []

        def go_silent_after_first_write(path, value):
            writes.append(path)
            result = original(path, value)
            if len(writes) == 1:
                self.host.fall_off()
            return result
        self.host.write = go_silent_after_first_write
        self.cycle()
        self.assertEqual(len(writes), 1)

    def test_power_is_not_recorded_as_applied_when_the_chip_goes_silent_after_the_last_write(self):
        self.learned()
        self.host.boot = "boot-2"
        (self.host.chip_dir / "link" / "l1_aspm").write_text("1\n")
        original = self.host.write

        def write(path, value):
            result = original(path, value)
            if path.endswith("/link/l1_aspm"):
                self.host.fall_off()
            return result
        self.host.write = write
        self.cycle()
        self.assertIsNone(self.saved()["power"])

    def test_a_chip_that_vanishes_between_the_presence_check_and_the_remove_gate_is_not_written_to(self):
        self.learned()
        self.host.fall_off()
        guard = self.guard()
        original = guard.chip_present
        calls = []

        def chip_present(identity):
            result = original(identity)
            if result and not calls:
                calls.append(1)
                shutil.rmtree(self.host.chip_dir)
            return result
        guard.chip_present = chip_present
        guard.cycle()
        self.assertNotIn(CHIP_REMOVE, [w[0] for w in self.host.writes])

    def test_no_power_write_starts_when_the_probe_before_it_crosses_the_deadline(self):
        guard = self.learned()
        for name in ("l0s_aspm", "l1_aspm"):
            (self.host.chip_dir / "link" / name).write_text("1\n")
        self.host.probe_delay = 1
        guard.power_off(self.saved()["identity"], self.host.monotonic() + 0.5)
        self.assertEqual([w for w in self.host.writes if "/link/" in w[0]], [])

    def test_no_removal_or_first_rescan_write_starts_when_the_identity_probe_before_it_crosses_the_deadline(self):
        guard = self.learned()
        identity = self.saved()["identity"]
        self.host.read_delay = 1
        self.host.fall_off()
        self.assertFalse(guard.pci_steps(identity, self.host.monotonic() + 0.5, True))
        self.assertEqual(self.host.destructive(), [])
        # An absent chip: the rescan is a write too.
        self.host.read_delay = 0
        self.host.write(str(self.host.sys_dir / "bus" / "pci" / "devices" / self.host.bdf / "remove"), "1")
        self.host.writes.clear()
        self.host.read_delay = 1
        self.assertFalse(guard.pci_steps(identity, self.host.monotonic() + 0.5, True))
        self.assertEqual(self.host.destructive(), [])

    def rescan_with_a_slow_log_line(self, message, fallback):
        guard = self.learned()
        identity = self.saved()["identity"]
        self.host.fall_off()
        self.host.write(str(self.host.sys_dir / "bus" / "pci" / "devices" / self.host.bdf / "remove"), "1")
        self.host.comes_back = "global" if fallback else "bus"
        self.host.writes.clear()
        say = guard.say

        def slow_say(text):
            if text == message:
                self.host.clock += 5
            say(text)
        guard.say = slow_say
        self.assertFalse(guard.pci_steps(identity, self.host.monotonic() + (12 if fallback else 3), False))
        return [w[0] for w in self.host.writes if w[0].endswith("rescan")]

    def test_no_bus_rescan_write_starts_when_the_log_line_before_it_crosses_the_deadline(self):
        self.assertEqual(self.rescan_with_a_slow_log_line("rescanning the PCI bus below the parent port", False), [])

    def test_no_global_rescan_write_starts_when_the_log_line_before_it_crosses_the_deadline(self):
        writes = self.rescan_with_a_slow_log_line("the chip is still missing: rescanning the whole bus", True)
        self.assertEqual(len(writes), 1)
        self.assertFalse(writes[0].endswith("/bus/pci/rescan"))

    def test_an_earlier_all_ones_read_does_not_remove_a_chip_that_answers_again_before_the_write(self):
        self.learned()
        self.host.fall_off()
        guard = self.guard()
        original = guard.recover

        def recover(identity, why, logged):
            self.host.set_config(HEALTHY)
            return original(identity, why, logged)
        guard.recover = recover
        guard.cycle()
        self.assertNotIn(CHIP_REMOVE, [w[0] for w in self.host.writes])

    def test_a_network_identity_that_changes_during_the_slow_all_ones_confirmation_is_not_removed(self):
        guard = self.learned()
        identity = self.saved()["identity"]
        self.host.fall_off()
        original = guard.lost_on_bus

        def lost_then_replaced(bdf):
            result = original(bdf)
            (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
            return result
        guard.lost_on_bus = lost_then_replaced
        self.assertFalse(guard.pci_steps(identity, self.host.monotonic() + 30, False))
        self.assertNotIn(CHIP_REMOVE, [w[0] for w in self.host.writes])

    def test_no_wait_separates_the_last_identity_check_from_the_removal_write(self):
        guard = self.learned()
        identity = self.saved()["identity"]
        self.host.fall_off()
        events = []
        exact, sleep, write = guard.exact, self.host.sleep, self.host.write

        def logged_exact(*args, **kwargs):
            events.append("exact")
            return exact(*args, **kwargs)

        def logged_sleep(seconds):
            events.append("sleep")
            return sleep(seconds)

        def logged_write(path, value):
            events.append("remove" if path.endswith("/remove") else "write")
            return write(path, value)
        guard.exact, self.host.sleep, self.host.write = logged_exact, logged_sleep, logged_write
        guard.pci_steps(identity, self.host.monotonic() + 30, False)
        before_removal = events[:events.index("remove")]
        self.assertEqual(before_removal[-1], "exact")

    def test_status_of_a_lost_chip_is_unusable_when_the_network_identity_changes_during_the_confirmation(self):
        guard = self.learned()
        self.host.fall_off()
        original = guard.lost_on_bus

        def lost_then_replaced(bdf):
            result = original(bdf)
            (self.host.chip_dir / "net" / "nic1" / "address").write_text("de:ad:be:ef:00:01\n")
            return result
        guard.lost_on_bus = lost_then_replaced
        status = guard.status()
        self.assertEqual((status["topology"], status["chip"], status["identity_confirmed"]), ("changing", "unknown", False))

    def test_a_chip_that_answers_during_the_identity_probe_is_not_removed_on_an_all_ones_read(self):
        guard = self.learned()
        identity = self.saved()["identity"]
        self.host.fall_off()
        exact = guard.exact

        def exact_then_answer(*args, **kwargs):
            result = exact(*args, **kwargs)
            self.host.set_config(HEALTHY)
            return result
        guard.exact = exact_then_answer
        guard.pci_steps(identity, self.host.monotonic() + 30, False)
        self.assertNotIn(CHIP_REMOVE, [w[0] for w in self.host.writes])

    def test_a_kernel_loss_line_still_removes_a_chip_whose_config_reads_fine(self):
        self.learned()
        self.host.log("igc 0000:04:00.0 nic1: PCIe link lost, device now detached")
        self.cycle()
        self.assertIn(CHIP_REMOVE, [w[0] for w in self.host.writes])

    def test_a_late_poll_with_slow_probes_and_a_slow_fallback_ends_inside_a_minute_of_the_loss(self):
        self.learned()
        self.host.boot = "boot-2"
        for name in ("l0s_aspm", "l1_aspm"):
            (self.host.chip_dir / "link" / name).write_text("1\n")
        lost_at = self.host.clock
        self.host.fall_off()
        self.host.comes_back = "global"
        self.host.return_delay = 6
        self.host.probe_delay = 0.5
        self.host.clock += 16
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 1)
        self.assertLess(self.host.clock - lost_at, 60)

    def go_silent_after(self, word):
        """Make the chip read all ones right after the `ip link set` command that carries `word`."""
        original = self.host.run

        def run(argv, timeout=10):
            result = original(argv, timeout)
            if argv[:3] == ["ip", "link", "set"] and word in argv:
                self.host.fall_off()
            return result
        self.host.run = run

    def test_the_chip_going_silent_after_the_bridge_command_stops_the_repair_before_up(self):
        self.learned()
        self.host.fall_off()
        self.go_silent_after("master")
        self.cycle()
        self.assertNotIn(["ip", "link", "set", "nic1", "up"], self.host.commands)

    def test_the_chip_going_silent_after_a_power_write_stops_the_repair_before_the_bridge(self):
        self.learned()
        for name in ("l1_aspm", "l1_2_aspm"):
            (self.host.chip_dir / "link" / name).write_text("1\n")
        self.host.fall_off()
        original = self.host.write

        def write(path, value):
            result = original(path, value)
            if "/link/" in path:
                self.host.fall_off()
            return result
        self.host.write = write
        self.cycle()
        self.assertFalse([c for c in self.host.commands if c[:3] == ["ip", "link", "set"] and "master" in c])

    def test_a_repair_is_not_counted_when_the_chip_goes_silent_after_the_up_command(self):
        self.learned()
        self.host.fall_off()
        self.go_silent_after("up")
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 0)

    def test_a_late_poll_with_a_slow_fallback_still_recovers_in_under_a_minute(self):
        self.learned()
        lost_at = self.host.clock
        self.host.fall_off()
        self.host.comes_back = "global"
        self.host.return_delay = 6
        self.host.clock += 15  # the timer was just missed: the check starts 15 s after the loss
        self.host.clock += 1   # the timer's own accuracy
        guard = self.cycle()
        self.assertEqual(guard.state["repairs_ok"], 1)
        self.assertLess(self.host.clock - lost_at, 60)


    def test_a_try_that_never_succeeds_ends_within_a_minute_of_the_loss(self):
        self.learned()
        lost_at = self.host.clock
        self.host.fall_off()
        self.host.comes_back = "never"
        self.host.clock += 16
        self.cycle()
        self.assertLess(self.host.clock - lost_at, 60)


if __name__ == "__main__":
    unittest.main()
