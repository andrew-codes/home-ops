"""A unittest suite that runs its tests several at a time, for a module whose tests wait on programs they start.

unittest runs a module's tests one after another unless the module says otherwise in load_tests:

    def load_tests(loader, tests, pattern):
        return parallel_suite.ParallelSuite(tests)

The tests run in threads of one process, so they may share nothing they change. Tests that share a class or
module fixture run one after another, as run_in_parallel.py groups them, and FIRSTMATE_VM_TEST_JOBS sets how
many run at a time, as it does there. Naming a class or a test instead of the module skips load_tests.
"""

import collections
import concurrent.futures
import unittest

import run_in_parallel


class RecordedResult(unittest.TestResult):
    """Keeps the calls that report tests, to be made on the run's own result later."""

    def __init__(self):
        super().__init__()
        self.calls = []


def recorder(name):
    return lambda self, *args: self.calls.append((name, args))


for name in ("startTest", "stopTest", "addSuccess", "addError", "addFailure", "addSkip", "addExpectedFailure",
             "addUnexpectedSuccess", "addSubTest", "addDuration"):
    setattr(RecordedResult, name, recorder(name))


def run_unit(tests):
    result = RecordedResult()
    unittest.TestSuite(tests).run(result)
    return result.calls


class ParallelSuite(unittest.TestSuite):
    def run(self, result, debug=False):
        if debug:
            return super().run(result, debug)
        units = collections.defaultdict(list)
        for test in run_in_parallel.flatten(self):
            units[run_in_parallel.unit_name(test)].append(test)
        pool = concurrent.futures.ThreadPoolExecutor(run_in_parallel.jobs())
        try:
            running = [pool.submit(run_unit, tests) for tests in units.values()]
            for unit in concurrent.futures.as_completed(running):
                # Made here, in one thread: unittest's results are not safe to call from several.
                for name, args in unit.result():
                    getattr(result, name)(*args)
                if result.shouldStop:
                    break
        finally:
            pool.shutdown(cancel_futures=True)
        return result
