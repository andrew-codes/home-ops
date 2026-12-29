"""`reset.py timing`, read after the real service loop has run cycles that go well or wrong.

HOO-1144: "a timing read that covers one whole reset". Rule: it answers only when a reset of the service
that runs now went from its start to a runner online, its stages are the last such reset's, each in order,
and they add up to the total. Checked for every order of up to four of: a good reset, one that fails at
the guest agent, at the handover or before its runner is online, and a restart of the service.
"""

import contextlib
import importlib.util
import io
import itertools
import pathlib
import subprocess
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("reset", HERE.parent / "files" / "reset.py")
reset = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reset)


class World:
    """The node, GitHub and the clock. Each cycle takes its own times, so stages of two cycles never add up."""

    def __init__(self, service_of):
        self.time = 1000.0
        self.cycle = 0
        self.outcomes = []
        self.outcome = None
        self.asked = 0
        self.service_of = service_of

    def now(self):
        return self.time

    def sleep(self, seconds):
        self.time += seconds

    def spend(self, part):
        self.time += self.cycle * 100 + part

    def load_filter(self):
        if not self.outcomes:
            self.service_of().stopping = True
            raise reset.Stopped
        self.cycle += 1
        self.outcome = self.outcomes.pop(0)
        self.asked = 0

    def stop(self):
        pass

    def rollback(self):
        self.spend(1)

    def start(self):
        pass

    def process(self):
        return "1"

    def secure_port(self):
        pass

    def port_secured(self):
        return True

    def filter_loaded(self):
        return True

    def agent_answers(self):
        if self.outcome == "agent":
            raise reset.StepFailed("agent", "no answer")
        self.spend(2)
        return True

    def hand_over(self, _configuration):
        if self.outcome == "handover":
            raise reset.StepFailed("handover", "refused")
        self.spend(3)

    def status(self):
        return {"status": "running"}

    def forget_old_runners(self):
        pass

    def new_runner(self, _name):
        return 1, "configuration"

    def delete_runner(self, _runner):
        return True

    def runner(self, _runner):
        if self.outcome == "offline":
            return {"status": "offline"}
        self.asked += 1
        if self.asked == 1:
            self.spend(4)
            return {"status": "online"}
        return None


def active(*_args, **_more):
    return subprocess.CompletedProcess([], 0)


class TimingTest(unittest.TestCase):
    def read(self, state_dir):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            code = reset.timing({"state_dir": state_dir, "limits": reset.DEFAULT_LIMITS}, run=active)
        return code, printed.getvalue().split("\n")[:-1]

    def test_the_timing_is_of_one_whole_reset_of_the_running_service(self):
        events = ("good", "agent", "handover", "offline", "restart")
        for length in range(1, 5):
            for order in itertools.product(events, repeat=length):
                with self.subTest(order=order), tempfile.TemporaryDirectory() as state_dir:
                    pathlib.Path(state_dir, "released").touch()
                    service = None
                    world = World(lambda: service)
                    expected, cycle = None, 0
                    runs = [[]]
                    for event in order:
                        if event == "restart":
                            runs.append([])
                            expected = None
                        else:
                            cycle += 1
                            runs[-1].append(event)
                            if event == "good":
                                expected = cycle
                    for outcomes in runs:
                        config = {"state_dir": state_dir,
                                  "limits": {**reset.DEFAULT_LIMITS, "online": 30, "poll": 10}}
                        service = reset.Service(config, world, world, clock=world.now, sleep=world.sleep,
                                                now=world.now)
                        world.outcomes = list(outcomes)
                        with contextlib.redirect_stdout(io.StringIO()):
                            service.run()
                        world.time += 7
                    code, lines = self.read(state_dir)
                    if expected is None:
                        self.assertEqual(code, 1, lines)
                        continue
                    self.assertEqual(code, 0, lines)
                    seconds = {line.split()[0]: int(line.split()[1]) for line in lines}
                    base = expected * 100
                    # The handover waits one poll before GitHub is first asked.
                    self.assertEqual(seconds, {"rollback": base + 1, "boot": base + 2, "handover": base + 3,
                                               "online": base + 4 + 10, "total": 4 * base + 1 + 2 + 3 + 4 + 10})

    def test_a_held_service_has_no_timing(self):
        with tempfile.TemporaryDirectory() as state_dir:
            self.assertEqual(self.read(state_dir)[0], 3)


if __name__ == "__main__":
    unittest.main()
