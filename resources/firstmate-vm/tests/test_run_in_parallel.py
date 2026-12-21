"""Checks run_in_parallel.py, which runs this folder's tests several at a time.

The rule, which no green run may break: the runner runs every test exactly once, runs the tests of
a class or module that shares a fixture, or is skipped as a whole, in one process, and fails
whenever a test fails, errors or its process dies. A runner that loses a failure would let `nx run
firstmate-vm:test` and CI pass with a broken test. Both checks go through every case up to a bound.
Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import itertools
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import types
import unittest

import run_in_parallel

RUNNER = pathlib.Path(run_in_parallel.__file__)
MODULE_KINDS = ("plain", "setUpModule", "tearDownModule")
CLASS_KINDS = ("plain", "setUpClass", "tearDownClass", "skipped")
OUTCOMES = {
    "pass": "pass",
    "fail": "self.fail('broken on purpose')",
    "error": "raise RuntimeError('broken on purpose')",
    "skip": "self.skipTest('skipped on purpose')",
    # A process that dies without unittest's report: a crash, or the kernel stopping it.
    "exit": "os._exit(3)",
    # One that dies after unittest reported OK, as a crash while the interpreter shuts down would.
    "exit at shutdown": "atexit.register(os._exit, 3)",
}


def classes_of(module_kind):
    """Every module shape: one or two classes of every kind, with one or two tests each."""
    shapes = list(itertools.product(CLASS_KINDS, (1, 2)))
    return [(module_kind, classes) for count in (1, 2) for classes in itertools.product(shapes, repeat=count)]


class GroupingTests(unittest.TestCase):
    """Every module shape alone, and beside every module of one class with two tests: modules plain or
    with a module fixture, holding one or two classes, plain, with a class fixture or skipped whole, of
    one or two tests each."""

    def make_module(self, name, kind, classes):
        module = types.ModuleType(name)
        sys.modules[name] = module
        self.addCleanup(sys.modules.pop, name)
        if kind != "plain":
            setattr(module, kind, lambda: None)
        for number, (class_kind, tests) in enumerate(classes):
            members = {f"test_{n}": lambda self: None for n in range(tests)}
            if class_kind in ("setUpClass", "tearDownClass"):
                members[class_kind] = classmethod(lambda cls: None)
            cls = type(f"Class{number}", (unittest.TestCase,), {"__module__": name, **members})
            if class_kind == "skipped":
                cls = unittest.skip("skipped as a whole")(cls)
            setattr(module, cls.__name__, cls)
        return module

    def test_every_test_runs_once_and_shared_fixtures_stay_in_one_process(self):
        loader = unittest.TestLoader()
        modules = [shape for kind in MODULE_KINDS for shape in classes_of(kind)]
        beside = [(kind, ((class_kind, 2),)) for kind in MODULE_KINDS for class_kind in CLASS_KINDS]
        cases = [[shape] for shape in modules] + [list(pair) for pair in itertools.product(modules, beside)]
        for case_number, case in enumerate(cases):
            suite = unittest.TestSuite()
            # Ids the rule says must share one process: a module with a fixture, a class with one or skipped whole.
            together = []
            for module_number, (kind, classes) in enumerate(case):
                name = f"shape_{case_number}_{module_number}"
                suite.addTests(loader.loadTestsFromModule(self.make_module(name, kind, classes)))
                if kind != "plain":
                    together.append({f"{name}.Class{c}.test_{t}" for c, (_, tests) in enumerate(classes) for t in range(tests)})
                    continue
                together += [{f"{name}.Class{c}.test_{t}" for t in range(tests)}
                             for c, (class_kind, tests) in enumerate(classes) if class_kind != "plain"]
            everything = sorted(test.id() for test in run_in_parallel.flatten(suite))
            # What each unit's process loads, kept as a list so that a unit started twice shows.
            loaded = [[test.id() for test in run_in_parallel.flatten(loader.loadTestsFromName(name))]
                      for name in run_in_parallel.units(suite)]
            with self.subTest(case=case):
                self.assertEqual(sorted(itertools.chain(*loaded)), everything)
                for ids in together:
                    self.assertTrue(any(ids <= set(unit) for unit in loaded), (ids, loaded))


class OutcomeTests(unittest.TestCase):
    """Every pair of test outcomes, in a class run test by test and in one with a shared fixture."""

    def run_folder(self, test_case):
        """Runs a copy of the runner in a folder that holds it and test_case.py with this text."""
        folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        shutil.copy(RUNNER, folder / RUNNER.name)
        (folder / "test_case.py").write_text(test_case)
        log = folder / "ran.log"
        log.write_text("")
        done = subprocess.run(
            [sys.executable, str(folder / RUNNER.name)], capture_output=True, text=True, stdin=subprocess.DEVNULL,
            env={**os.environ, "RAN_LOG": str(log), "FIRSTMATE_VM_TEST_JOBS": "2"}, timeout=60)
        return done, log.read_text().splitlines()

    def test_the_run_fails_whenever_a_test_fails_errors_or_its_process_dies(self):
        for holder in ("test by test", "shared fixture"):
            for outcomes in itertools.product(OUTCOMES, repeat=2):
                with self.subTest(holder=holder, outcomes=outcomes):
                    fixture = "    @classmethod\n    def setUpClass(cls):\n        pass\n" if holder == "shared fixture" else ""
                    tests = "".join(
                        f"    def test_{number}_{outcome.replace(' ', '_')}(self):\n"
                        f"        with open(os.environ['RAN_LOG'], 'a') as log:\n"
                        f"            log.write(self.id() + '\\n')\n"
                        f"        {OUTCOMES[outcome]}\n"
                        for number, outcome in enumerate(outcomes))
                    done, ran = self.run_folder(f"import atexit, os, unittest\n\nclass Case(unittest.TestCase):\n{fixture}{tests}")
                    good = all(outcome in ("pass", "skip") for outcome in outcomes)
                    self.assertEqual(done.returncode, 0 if good else 1, done.stdout + done.stderr)
                    self.assertEqual(done.stdout.rstrip().splitlines()[-1].split()[0], "OK" if good else "FAILED")
                    # In one process a test that kills it also stops the tests after it.
                    started = list(outcomes) if holder == "test by test" or "exit" not in outcomes[:1] else outcomes[:1]
                    self.assertEqual(sorted(ran), sorted(f"test_case.Case.test_{n}_{o.replace(' ', '_')}" for n, o in enumerate(started)))
                    # unittest names a failed test in its report, which a process that dies never writes.
                    finished = started if holder == "test by test" or "exit" not in outcomes else ()
                    for number, outcome in enumerate(finished):
                        if outcome in ("fail", "error"):
                            self.assertIn(f"test_{number}_{outcome}", done.stdout)

    def test_a_test_module_that_cannot_be_imported_fails_the_run_with_its_error(self):
        done, ran = self.run_folder("import a_module_nobody_wrote\n")
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn("ModuleNotFoundError: No module named 'a_module_nobody_wrote'", done.stdout)
        self.assertEqual(ran, [])


if __name__ == "__main__":
    unittest.main()
