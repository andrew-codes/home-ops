"""Runs every test in this folder, several at a time, and fails when any of them fails.

`python3 -m unittest discover -s tests` runs the same tests one after another, which takes about an
hour: most of them run a whole Ansible play, and Ansible spends about half a second of processor time
on each task. Each test here runs in a Python process of its own, except that the tests of a class or
module with a shared fixture (setUpClass, setUpModule and their teardowns), or one skipped as a whole,
run together in one process, so the fixture is set up once. A line is printed as each of them ends.

From resources/firstmate-vm:

    python3 tests/run_in_parallel.py                 # every test, FIRSTMATE_VM_TEST_JOBS at a time
    python3 tests/run_in_parallel.py test_verify     # the named tests, one after another

FIRSTMATE_VM_TEST_JOBS defaults to the number of processors this process may use.
"""

import collections
import concurrent.futures
import dataclasses
import os
import re
import signal
import subprocess
import sys
import threading
import time
import unittest

SELF = os.path.abspath(__file__)
TESTS = os.path.dirname(SELF)
# The end of unittest's own report. Output a test prints can follow it, so the last one counts.
SUMMARY = re.compile(r"^Ran (\d+) tests? in [\d.]+s\n\n(OK|FAILED)(?: \((.*)\))?$", re.M)
# The lines unittest itself writes at verbosity 1; anything else in a unit's output is shown.
OWN_LINES = re.compile(r"^(|[.sxuFE]+|-{70}|Ran \d+ tests? in [\d.]+s|(OK|FAILED)( \(.*\))?)$")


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
    # discover reports a module it could not import as a test of this class named after the
    # module. Loading the module again by that name reports the same error, with its traceback.
    if isinstance(test, unittest.loader._FailedTest):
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


@dataclasses.dataclass
class Unit:
    name: str
    returncode: int
    output: str
    seconds: float

    def summary(self):
        """How many tests ran, OK or FAILED and the counts in brackets, or None when unittest wrote no report."""
        found = SUMMARY.findall(self.output)
        if not found:
            return None
        ran, verdict, details = found[-1]
        counts = collections.Counter()
        for part in filter(None, details.split(", ")):
            key, value = part.rsplit("=", 1)
            counts[key] = int(value)
        return int(ran), verdict, counts

    def passed(self):
        summary = self.summary()
        return self.returncode == 0 and summary is not None and summary[1] == "OK"

    def shows_output(self):
        return not self.passed() or any(not OWN_LINES.match(line) for line in self.output.splitlines())


class Runner:
    def __init__(self, jobs):
        self.jobs = jobs
        self.running = set()
        self.lock = threading.Lock()
        self.stopping = False

    def run_unit(self, name):
        started = time.monotonic()
        with self.lock:
            if self.stopping:
                return None
            # A session of its own, so that stopping the run stops what the unit started as well.
            process = subprocess.Popen(
                [sys.executable, SELF, name], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, text=True, errors="replace", start_new_session=True)
            self.running.add(process)
        output, _ = process.communicate()
        with self.lock:
            self.running.discard(process)
        return Unit(name, process.returncode, output, time.monotonic() - started)

    def stop(self, signum, _frame):
        with self.lock:
            self.stopping = True
            for process in self.running:
                try:
                    os.killpg(process.pid, signum)
                except ProcessLookupError:
                    pass
        sys.exit(128 + signum)

    def run(self, names):
        done = []
        started = time.monotonic()
        for signum in (signal.SIGINT, signal.SIGTERM):
            signal.signal(signum, self.stop)
        pool = concurrent.futures.ThreadPoolExecutor(self.jobs)
        try:
            for future in concurrent.futures.as_completed([pool.submit(self.run_unit, name) for name in names]):
                unit = future.result()
                done.append(unit)
                summary = unit.summary()
                ran = summary[0] if summary else "?"
                verdict = "ok" if unit.passed() else "FAIL"
                print(f"{verdict:<4} {unit.seconds:7.1f}s  {ran:>3} tests  {unit.name}", flush=True)
        finally:
            pool.shutdown(wait=True, cancel_futures=True)
        return report(done, time.monotonic() - started, self.jobs)


def report(done, seconds, jobs):
    """Prints what unittest would for the whole run and returns the exit code."""
    totals = collections.Counter()
    ran = 0
    for unit in done:
        if unit.shows_output():
            print(f"\n{'=' * 70}\n{unit.name} (exit code {unit.returncode}):\n{unit.output.rstrip()}")
        summary = unit.summary()
        if summary is None:
            totals["errors"] += 1
            continue
        ran += summary[0]
        totals.update(summary[2])
        # unittest exits non-zero on its own verdict; anything else is the process failing.
        if unit.returncode != 0 and summary[1] == "OK":
            totals["errors"] += 1
    passed = all(unit.passed() for unit in done)
    details = ", ".join(f"{key}={value}" for key, value in totals.items() if value)
    print(f"\n{'-' * 70}\nRan {ran} tests in {seconds:.1f}s, {jobs} at a time\n")
    print(("OK" if passed else "FAILED") + (f" ({details})" if details else ""))
    return 0 if passed else 1


def jobs():
    value = os.environ.get("FIRSTMATE_VM_TEST_JOBS")
    if value:
        return max(1, int(value))
    return getattr(os, "process_cpu_count", os.cpu_count)() or 1


if __name__ == "__main__":
    if len(sys.argv) > 1:
        # Test output reaches the same pipe as unittest's report; line buffering keeps it in order.
        sys.stdout.reconfigure(line_buffering=True)
        unittest.main(module=None)
    else:
        suite = unittest.TestLoader().discover(TESTS, top_level_dir=TESTS)
        sys.exit(Runner(jobs()).run(units(suite)))
