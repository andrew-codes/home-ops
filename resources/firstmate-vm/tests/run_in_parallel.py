"""Runs every test in this folder, several at a time, and fails when any of them fails.

Most of the tests run a whole Ansible play, and Ansible spends about half a second of processor time on
each task, so one after another they take about an hour. `python3 -m unittest discover -s tests` runs the
same tests, but only those of test_verify several at a time. Each test here runs in a Python process of
its own, except that the tests of a class or module with a shared fixture (setUpClass, setUpModule and
their teardowns), or one skipped as a whole, run together in one process, so the fixture is set up once.
A line is printed as each of them ends.

From resources/firstmate-vm:

    python3 tests/run_in_parallel.py                 # every test, FIRSTMATE_VM_TEST_JOBS at a time
    python3 tests/run_in_parallel.py test_deploy     # the named tests, one after another

A module that makes itself a parallel_suite.ParallelSuite, such as test_verify, runs its tests several at a
time when it is named too. FIRSTMATE_VM_TEST_JOBS defaults to the number of processors this process may use.
"""

import collections
import concurrent.futures
import dataclasses
import importlib
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import leftovers

leftovers.begin()

SELF = os.path.abspath(__file__)
TESTS = os.path.dirname(SELF)
COUNTS = ("failures", "errors", "skipped", "expected failures", "unexpected successes")
# unittest exits with this when nothing ran and nothing was skipped.
NO_TESTS_RAN = 5
# How long a unit has to end after the run is stopped before it is killed.
STOP_SECONDS = 5


def flatten(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from flatten(test)
        else:
            yield test


def overrides(cls, name):
    return getattr(cls, name).__func__ is not getattr(unittest.TestCase, name).__func__


def unit_name(test):
    """The name that loads this test and the tests that have to run in the same process as it."""
    # discover reports a module it could not import, or one that raised SkipTest as it was imported,
    # as a test named after the module. load() imports that module again and makes the same test.
    if type(test).__module__ == unittest.loader.__name__:
        return test._testMethodName
    cls = type(test)
    module = sys.modules[cls.__module__]
    if hasattr(module, "setUpModule") or hasattr(module, "tearDownModule"):
        return cls.__module__
    if overrides(cls, "setUpClass") or overrides(cls, "tearDownClass") or getattr(cls, "__unittest_skip__", False):
        return f"{cls.__module__}.{cls.__qualname__}"
    return test.id()


def units(suite):
    """The names to run, each once, in the order to start them."""
    tests = list(flatten(suite))
    singles = {test.id() for test in tests}
    # Groups start first: they hold several tests each, so they tend to take longest, and the
    # longest unit started last would make the whole run that much longer.
    return sorted(dict.fromkeys(unit_name(test) for test in tests), key=lambda name: name in singles)


def load(name, folder=TESTS):
    """The tests a unit's name stands for, loaded as discover loaded them for the whole run."""
    loader = unittest.TestLoader()
    path = os.path.join(folder, *name.split("."))
    if not (os.path.isfile(f"{path}.py") or os.path.isfile(os.path.join(path, "__init__.py"))):
        return loader.loadTestsFromName(name)
    # A whole module or package. Loading it by name stops at a SkipTest or an error raised as it is imported,
    # where discover reports a skipped or a failing test; these are the tests discover makes for them.
    try:
        module = importlib.import_module(name)
    except unittest.SkipTest as error:
        return unittest.loader._make_skipped_test(name, error, loader.suiteClass)
    except Exception:
        return unittest.loader._make_failed_import_test(name, loader.suiteClass)[0]
    return loader.loadTestsFromModule(module, pattern="test*.py")


def run_named(names, result_path=None):
    """Runs the named units one after another and returns unittest's exit code."""
    # Test output shares a file with warnings, which go to stderr; line buffering keeps them in order.
    sys.stdout.reconfigure(line_buffering=True)
    suite = unittest.TestSuite(load(name) for name in names)
    # With a result file, unittest's own report goes into it, so that the output is only the tests' own.
    stream = io.StringIO() if result_path else sys.stderr
    result = unittest.TextTestRunner(stream, warnings=None if sys.warnoptions else "default").run(suite)
    if result_path:
        # A file of its own, so that nothing a test prints can change what the run counts.
        with open(result_path, "w") as file:
            json.dump({
                "ran": result.testsRun, "successful": result.wasSuccessful(), "report": stream.getvalue(),
                "counts": dict(zip(COUNTS, map(len, (
                    result.failures, result.errors, result.skipped, result.expectedFailures,
                    result.unexpectedSuccesses)))),
                "durations": result.collectedDurations}, file)
    if not result.wasSuccessful():
        return 1
    return NO_TESTS_RAN if result.testsRun == 0 and not result.skipped else 0


def read_result(path):
    """What run_named wrote to its result file, or None when its process died before it wrote the whole of it."""
    try:
        with open(path) as file:
            return json.load(file)
    except (FileNotFoundError, ValueError):
        return None


@dataclasses.dataclass
class Unit:
    name: str
    returncode: int
    output: str
    seconds: float
    # What read_result() gives. report() counts None as an error.
    result: dict | None

    def passed(self):
        return self.returncode == 0 and self.result is not None and self.result["successful"]

    def shows_output(self):
        return not self.passed() or bool(self.output.strip())


def group_has_live_member(group):
    """Whether a process other than a zombie is in the group, as `ps` lists them."""
    listing = subprocess.run(["ps", "-A", "-o", "pgid=,stat="], capture_output=True, text=True, check=True).stdout
    return any(
        fields[0] == str(group) and not fields[1].startswith("Z")
        for fields in (line.split() for line in listing.splitlines()) if len(fields) == 2)


def kill_group(group, signum):
    try:
        os.killpg(group, signum)
    except ProcessLookupError:
        pass
    except PermissionError:
        # macOS refuses a signal to a group that holds only zombies, such as its finished, unreaped
        # leader, where Linux accepts it. Nothing is left to signal then. Any other refusal means a live
        # process was left unsignalled, and is raised.
        if sys.platform != "darwin" or group_has_live_member(group):
            raise


class Runner:
    def __init__(self, jobs):
        self.jobs = jobs
        # Units whose process group may still hold processes. Each one's process stays unreaped until
        # it leaves this set, so that its id, which is its group's, cannot go to another process.
        self.running = set()
        # Reentrant, since stop() takes it in a signal handler that can interrupt its holder.
        self.lock = threading.RLock()
        self.ended = threading.Condition(self.lock)
        self.stopping = False

    def run_unit(self, name, path):
        started = time.monotonic()
        # A file, not a pipe: a process the unit leaves running would hold a pipe open, and the unit's end
        # would wait for it.
        with open(f"{path}.out", "w+b") as output:
            with self.lock:
                if self.stopping:
                    return None
                # A session of its own, so that its process group holds what the unit starts, which can
                # then be signalled together. A process that leaves the group is beyond reach.
                process = subprocess.Popen(
                    [sys.executable, SELF, "--result", f"{path}.json", name], stdin=subprocess.DEVNULL,
                    stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
                self.running.add(process)
            # Ended, but left unreaped until its group is gone (see self.running).
            os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOWAIT)
            with self.lock:
                # Whatever the unit left running in its group ends with it.
                kill_group(process.pid, signal.SIGKILL)
                process.wait()
                self.running.discard(process)
                self.ended.notify_all()
            output.seek(0)
            text = output.read().decode(errors="replace")
        return Unit(name, process.returncode, text, time.monotonic() - started, read_result(f"{path}.json"))

    def stop(self, signum, _frame):
        with self.lock:
            already = self.stopping
            self.stopping = True
            for process in self.running:
                kill_group(process.pid, signum)
        # A second signal, such as a second Ctrl-C, is only passed on: exiting again would cut short the
        # first exit, which kills what is still running after STOP_SECONDS.
        if not already:
            sys.exit(128 + signum)

    def kill_stragglers(self):
        """Kills each unit still running STOP_SECONDS after the stop, such as a test that ignores the signal."""
        with self.ended:
            self.ended.wait_for(lambda: not self.running, STOP_SECONDS)
            for process in self.running:
                kill_group(process.pid, signal.SIGKILL)

    def run(self, names):
        done = []
        started = time.monotonic()
        for signum in (signal.SIGINT, signal.SIGTERM):
            signal.signal(signum, self.stop)
        with tempfile.TemporaryDirectory() as results:
            pool = concurrent.futures.ThreadPoolExecutor(self.jobs)
            try:
                futures = [pool.submit(self.run_unit, name, os.path.join(results, str(number)))
                           for number, name in enumerate(names)]
                for future in concurrent.futures.as_completed(futures):
                    unit = future.result()
                    done.append(unit)
                    ran = unit.result["ran"] if unit.result else "?"
                    verdict = "ok" if unit.passed() else "FAIL"
                    print(f"{verdict:<4} {unit.seconds:7.1f}s  {ran:>3} tests  {unit.name}", flush=True)
            finally:
                if self.stopping:
                    self.kill_stragglers()
                pool.shutdown(wait=True, cancel_futures=True)
        return report(done, time.monotonic() - started, self.jobs)


def report(done, seconds, jobs):
    """Prints what unittest would for the whole run and returns the exit code it would."""
    totals = collections.Counter()
    ran = 0
    for unit in done:
        if unit.shows_output():
            print(f"\n{'=' * 70}\n{unit.name} (exit code {unit.returncode}):")
            if unit.output.strip():
                print(unit.output.rstrip())
            if unit.result and not unit.passed():
                print(unit.result["report"].rstrip())
        if unit.result is None:
            totals["errors"] += 1
            continue
        ran += unit.result["ran"]
        totals.update(unit.result["counts"])
        # unittest exits non-zero on its own verdict; anything else is the process failing.
        if unit.returncode != 0 and unit.result["successful"]:
            totals["errors"] += 1
    passed = all(unit.passed() for unit in done)
    details = ", ".join(f"{key}={value}" for key, value in totals.items() if value)
    print(f"\n{'-' * 70}\nRan {ran} tests in {seconds:.1f}s, {jobs} at a time\n")
    if not passed:
        verdict, code = "FAILED", 1
    elif ran == 0 and not totals["skipped"]:
        verdict, code = "NO TESTS RAN", NO_TESTS_RAN
    else:
        verdict, code = "OK", 0
    print(verdict + (f" ({details})" if details else ""))
    return code


def jobs():
    value = os.environ.get("FIRSTMATE_VM_TEST_JOBS")
    if value:
        return max(1, int(value))
    # os.cpu_count counts every processor of the computer, including those this process may not use.
    if hasattr(os, "process_cpu_count"):
        return os.process_cpu_count() or 1
    if hasattr(os, "sched_getaffinity"):
        return len(os.sched_getaffinity(0))
    return os.cpu_count() or 1


if __name__ == "__main__":
    if len(sys.argv) > 1:
        arguments = sys.argv[1:]
        result_path = None
        if arguments[0] == "--result":
            result_path, arguments = arguments[1], arguments[2:]
        sys.exit(run_named(arguments, result_path))
    else:
        suite = unittest.TestLoader().discover(TESTS, top_level_dir=TESTS)
        sys.exit(Runner(jobs()).run(units(suite)))
