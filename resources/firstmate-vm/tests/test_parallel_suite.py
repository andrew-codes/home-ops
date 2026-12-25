"""Checks parallel_suite.py, which runs a module's tests several at a time.

The rule, which no green run may break: a run reports every test exactly once, with what unittest reports for
it when the tests run one after another. A suite that lost a failure would let test_verify pass with a broken
check. Run with `python3 -m unittest discover -s tests -p test_parallel_suite.py` from resources/firstmate-vm.
"""

import collections
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

import leftovers
import parallel_suite

leftovers.begin()

TESTS = pathlib.Path(parallel_suite.__file__).parent
# One test for each way a test can end, and a class and a module fixture, which hold their tests together.
MODULE = """\
import unittest
import parallel_suite


class Outcomes(unittest.TestCase):
    def test_pass(self):
        pass

    def test_fail(self):
        self.fail("broken on purpose")

    def test_error(self):
        raise RuntimeError("broken on purpose")

    def test_error_in_cleanup(self):
        self.addCleanup(self.fail, "broken on purpose")

    def test_skip(self):
        self.skipTest("skipped on purpose")

    def test_one_failing_subtest_of_three(self):
        for number in range(3):
            with self.subTest(number=number):
                self.assertNotEqual(number, 1)

    @unittest.expectedFailure
    def test_expected_failure(self):
        self.fail("broken on purpose")

    @unittest.expectedFailure
    def test_unexpected_success(self):
        pass


@unittest.skip("skipped as a whole")
class SkippedWhole(unittest.TestCase):
    def test_it(self):
        self.fail("never runs")


class Fixture(unittest.TestCase):
    ready = 0

    @classmethod
    def setUpClass(cls):
        cls.ready += 1

    def test_first(self):
        self.assertEqual(self.ready, 1)

    def test_second(self):
        self.assertEqual(self.ready, 1)


class BrokenFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raise RuntimeError("broken on purpose")

    def test_it(self):
        pass
"""
LOAD_TESTS = """

def load_tests(loader, tests, pattern):
    return parallel_suite.ParallelSuite(tests)
"""


def jobs(number):
    return mock.patch.dict(os.environ, FIRSTMATE_VM_TEST_JOBS=str(number))


def suite_of(count, body):
    """A parallel suite of that many tests, each of which calls body."""
    case = type("Case", (unittest.TestCase,), {f"test_{number}": lambda self: body() for number in range(count)})
    return parallel_suite.ParallelSuite(unittest.defaultTestLoader.loadTestsFromTestCase(case))


class ParallelSuiteTests(unittest.TestCase):
    def unittest_reports(self, text):
        """What `python3 -m unittest -v discover` says about a module: its exit code, each test's line and the totals."""
        with tempfile.TemporaryDirectory() as folder:
            (pathlib.Path(folder) / "test_sample.py").write_text(text)
            # Nx gives its tasks FORCE_COLOR, and Python 3.14 then colours the totals these tests read as plain
            # text, so the run says for itself that it wants none.
            done = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-v", "-s", folder], capture_output=True, text=True,
                stdin=subprocess.DEVNULL,
                env=dict(os.environ, PYTHONPATH=str(TESTS), FIRSTMATE_VM_TEST_JOBS="4", PYTHON_COLORS="0"))
        lines = collections.Counter(re.findall(r"^(?:test_\w+ \(.*|  test_\w+ \(.*|(?:FAIL|ERROR): .*)$", done.stderr, re.M))
        totals = re.search(r"^Ran (\d+) tests? in .*\n\n(.*)$", done.stderr, re.M)
        self.assertTrue(totals, done.stderr)
        return done.returncode, lines, totals.groups()

    def test_reports_every_test_as_unittest_does_one_after_another(self):
        one_after_another = self.unittest_reports(MODULE)
        self.assertEqual(self.unittest_reports(MODULE + LOAD_TESTS), one_after_another)
        # The comparison is worth nothing unless the sample ran and failed.
        code, lines, (ran, verdict) = one_after_another
        self.assertEqual((code, ran), (1, "11"))
        self.assertEqual(verdict, "FAILED (failures=3, errors=2, skipped=2, expected failures=1, unexpected successes=1)")
        self.assertTrue(any("test_one_failing_subtest_of_three" in line and "number=1" in line for line in lines), lines)

    def test_passes_when_every_test_passes(self):
        passing = "import unittest, parallel_suite\nclass Case(unittest.TestCase):\n    def test_it(self): pass\n"
        code, _, totals = self.unittest_reports(passing + LOAD_TESTS)
        self.assertEqual((code, totals), (0, ("1", "OK")))

    def test_runs_as_many_at_a_time_as_asked_and_no_more(self):
        # Each test waits until three run at the same time, which one after another never happens.
        together = threading.Barrier(3, timeout=30)
        running, most, lock = [0], [0], threading.Lock()

        def body():
            with lock:
                running[0] += 1
                most[0] = max(most[0], running[0])
            together.wait()
            with lock:
                running[0] -= 1

        with jobs(3):
            result = suite_of(9, body).run(unittest.TestResult())
        self.assertEqual((result.testsRun, result.errors, most[0]), (9, [], 3))

    def test_stops_at_the_first_failure_when_asked(self):
        started = []

        def body():
            started.append(1)
            if len(started) > 1:
                time.sleep(0.1)  # Time for the run to hear of the first failure before the next test starts.
            self.fail("broken on purpose")

        result = unittest.TestResult()
        result.failfast = True
        with jobs(1):
            suite_of(50, body).run(result)
        self.assertEqual((result.testsRun, len(result.failures)), (1, 1))
        # Reporting one failure is not enough: the tests still waiting must not run on unseen.
        self.assertLess(len(started), 25)


if __name__ == "__main__":
    unittest.main()
