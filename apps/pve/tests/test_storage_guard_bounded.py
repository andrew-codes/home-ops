"""Bounded check of the storage guard's safety rules, on the real script and a fake sysfs tree.

Every sequence of up to four events, from the eight below, is run through the guard one
cycle per event, and each cycle is judged against rules written from the plan to keep the
storage port up (the approved plan for pve-next's storage port):

1. The guard removes or rescans a PCI device only in a cycle where the chip's config space
   read all ones (or the chip was missing) or the kernel logged the line for its address,
   and then it always does, unless it is halted. A degraded link never counts.
2. Those writes go only to the chip, its parent port or the whole-bus rescan, and the
   power saving writes only to the chip and its parent port.
3. No more than three repairs in a row fail before the guard halts, and a halted guard
   writes nothing until reset.

The expected answer comes from the tree before the cycle (is the chip missing or reading
all ones) and from the event, never from the guard's own state.
"""

import contextlib
import io
import itertools
import pathlib
import tempfile
import unittest

from fake_storage_sysfs import LOST, FakeHost, guard_module

EVENTS = ("ok", "degraded", "fall", "log_chip", "log_other", "never", "bus", "reset")
MAX_LENGTH = 4
CHIP = "bus/pci/devices/0000:04:00.0/"
PARENT = "bus/pci/devices/0000:00:02.1/"
BUS_RESCAN = "bus/pci/rescan"


def chip_is_gone(host):
    chip = host.port / host.bdf
    return not chip.exists() or (chip / "config").read_bytes() == LOST


class StorageGuardBoundedTest(unittest.TestCase):
    def run_sequence(self, events):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            host = FakeHost(root)
            state_dir = str(root / "state")

            def cycle():
                guard = guard_module.Guard(host, "nic1", "vmbr1", state_dir)
                guard.say = lambda message: None
                guard.cycle()
                return guard

            cycle()  # learns the chip while it is healthy
            failed_in_a_row = 0
            halted = False
            for position, event in enumerate(events):
                host.writes.clear()
                host.kernel_log = ""
                if event == "degraded" and (host.port / host.bdf).exists():
                    (host.port / host.bdf / "net" / "nic1" / "carrier").write_text("0\n")
                    (host.port / host.bdf / "net" / "nic1" / "speed").write_text("100\n")
                elif event == "fall" and (host.port / host.bdf).exists():
                    host.fall_off()
                elif event == "log_chip":
                    host.kernel_log = "igc 0000:04:00.0: PCIe link lost, device now detached\n"
                elif event == "log_other":
                    host.kernel_log = "igc 0000:05:00.0: PCIe link lost, device now detached\n"
                elif event == "never":
                    host.comes_back = "never"
                elif event == "bus":
                    host.comes_back = "bus"
                elif event == "reset":
                    with contextlib.redirect_stdout(io.StringIO()):
                        guard_module.main(["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", state_dir,
                                           "--sys-root", str(host.sys_dir), "reset"])
                    halted, failed_in_a_row = False, 0
                trigger = chip_is_gone(host) or event == "log_chip"
                cycle()
                where = "%s at %d" % (list(events), position)
                destructive = host.destructive()
                paths = [path for path, _ in destructive]

                self.assertEqual(bool(destructive), trigger and not halted, where)
                self.assertTrue(set(paths) <= {CHIP + "remove", PARENT + "rescan", BUS_RESCAN}, where)
                for path, _ in host.writes:
                    if path not in paths:
                        self.assertTrue(path.startswith((CHIP, PARENT)), "%s wrote %s" % (where, path))
                if destructive:
                    failed_in_a_row = failed_in_a_row + 1 if chip_is_gone(host) else 0
                    self.assertLessEqual(failed_in_a_row, 3, where)
                    halted = failed_in_a_row == 3
            return True

    def test_every_sequence_up_to_four_events(self):
        count = 0
        for length in range(1, MAX_LENGTH + 1):
            for events in itertools.product(EVENTS, repeat=length):
                self.assertTrue(self.run_sequence(events))
                count += 1
        self.assertEqual(count, sum(len(EVENTS) ** n for n in range(1, MAX_LENGTH + 1)))


if __name__ == "__main__":
    unittest.main()
