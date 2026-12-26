"""HOO-781 requires the first isolation probe before jobs; the follow-up permits a manual release."""

import contextlib
import importlib.util
import io
import itertools
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import leftovers

leftovers.begin()

source = pathlib.Path(__file__).resolve().parents[1] / "files" / "reset.py"
spec = importlib.util.spec_from_file_location("reset", source)
reset = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reset)

START = ["systemctl", "start", "--no-block", "windows-ci-reset.service"]
EVENTS = ("maintenance hold", "maintenance resume", "reached", "passed", "manual release", "restart")


def act(event, config):
    if event == "restart":
        return
    if event == "manual release":
        reset.release(config)
    elif event == "maintenance resume":
        reset.resume(config)
    else:
        reset.hold(config)
        if event == "reached":
            reset.keep(config)
        elif event == "passed":
            reset.resume(config)
            reset.release(config)


class InitialHoldTest(unittest.TestCase):
    def test_reset_admission_in_every_order_of_four_events(self):
        admitted = set()
        for events in itertools.product(EVENTS, repeat=4):
            with self.subTest(events=events), tempfile.TemporaryDirectory() as directory:
                config = {
                    "state_dir": directory,
                    "lock_file": directory + "/lock",
                    "limits": reset.DEFAULT_LIMITS,
                }
                starts = []

                def systemctl(argv):
                    self.assertEqual(argv, START)
                    starts.append(argv)
                    return subprocess.CompletedProcess(argv, 0)

                with patch.object(reset.subprocess, "run", systemctl), contextlib.redirect_stdout(io.StringIO()):
                    reset.resume(config)
                    self.assertEqual(starts, [], "fresh install started the reset service")
                    authorized = maintenance = False
                    for event in events:
                        starts.clear()
                        act(event, config)
                        if event in ("passed", "manual release", "maintenance resume"):
                            maintenance = False
                        elif event in ("maintenance hold", "reached"):
                            maintenance = True
                        if event in ("passed", "manual release"):
                            authorized = True
                        elif event == "reached":
                            authorized = False
                        can_run = authorized and not maintenance
                        self.assertEqual(bool(starts), can_run and event != "restart", event)

                        # A new service object reads the same files, without the earlier object's state.
                        service = reset.Service(config, None, None)
                        with patch.object(service, "cycle", side_effect=reset.Stopped) as cycle:
                            service.run()
                        self.assertEqual(cycle.call_count, int(can_run), event)
                        admitted.add(can_run)
        self.assertEqual(admitted, {False, True})
        print("1296 event orders checked against the reset commands and process loop")

    def test_reports_only_the_normal_initial_wait_as_an_initial_hold(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(reset.subprocess, "run"):
            config = {
                "state_dir": directory,
                "lock_file": directory + "/lock",
                "limits": reset.DEFAULT_LIMITS,
                "vmid": 30400,
                "node": "node-b",
            }
            node = reset.Node(config)
            with patch.object(node, "clean_snapshot", return_value={"snaptime": 1796083200}):
                def holds():
                    text = reset.readings(
                        config, node, "node-b", 1796083260,
                        run=lambda argv: subprocess.CompletedProcess(argv, 3),
                    )
                    series = dict(line.rsplit(" ", 1) for line in text.splitlines())
                    return series['windows_ci_reset_initial_hold{host="node-b"}'], series['windows_ci_reset_held{host="node-b"}']

                self.assertEqual(holds(), ("1", "1"))
                reset.hold(config)
                self.assertEqual(holds(), ("0", "1"))
                reset.resume(config)
                self.assertEqual(holds(), ("1", "1"))
                reset.keep(config)
                self.assertEqual(holds(), ("0", "1"))
                reset.release(config)
                self.assertEqual(holds(), ("0", "0"))


if __name__ == "__main__":
    unittest.main()
