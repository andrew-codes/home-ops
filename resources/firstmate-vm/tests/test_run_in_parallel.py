"""Checks run_in_parallel.py, which runs this folder's tests several at a time.

The rule, which no green run may break: the runner runs every test exactly once, runs the tests of
a class or module that shares a fixture, or is skipped as a whole, in one process, and fails
whenever a test fails, errors or its process dies. Like unittest, it fails when no test ran and
none was skipped, passes a module that skips itself as it is imported, counts what the tests did
whatever they print, and shows what they print. A runner that loses a failure would let `nx run
firstmate-vm:test` and CI pass with a broken test. The first two checks go through every case up to
a bound.
Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import itertools
import os
import pathlib
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest

import run_in_parallel

RUNNER = pathlib.Path(run_in_parallel.__file__)
MODULE_KINDS = ("plain", "setUpModule", "tearDownModule")
CLASS_KINDS = ("plain", "setUpClass", "tearDownClass", "skipped")
FAKE_REPORT = "Ran 7 tests in 0.0s\n\nFAILED (errors=7, garbled)"
OUTCOMES = {
    "pass": "pass",
    "fail": "self.fail('broken on purpose')",
    "error": "raise RuntimeError('broken on purpose')",
    "skip": "self.skipTest('skipped on purpose')",
    # A process that dies without unittest's report: a crash, or the kernel stopping it.
    "exit": "os._exit(3)",
    # One that dies after unittest reported OK, as a crash while the interpreter shuts down would.
    "exit at shutdown": "atexit.register(os._exit, 3)",
    # A test that prints, after unittest's own report, text that reads like a different one.
    "pass printing a report": f"atexit.register(print, {FAKE_REPORT!r})",
}
GOOD = ("pass", "skip", "pass printing a report")
TOTAL = re.compile(r"^Ran (\d+) tests in [\d.]+s, \d+ at a time$", re.M)


def classes_of(module_kind):
    """Every module shape: one or two classes of every kind, with one or two tests each."""
    shapes = list(itertools.product(CLASS_KINDS, (1, 2)))
    return [(module_kind, classes) for count in (1, 2) for classes in itertools.product(shapes, repeat=count)]


def module_text(kind, classes):
    lines = ["import unittest", ""]
    if kind != "plain":
        lines += [f"def {kind}():", "    pass", ""]
    for number, (class_kind, tests) in enumerate(classes):
        if class_kind == "skipped":
            lines.append("@unittest.skip('skipped as a whole')")
        lines.append(f"class Class{number}(unittest.TestCase):")
        if class_kind in ("setUpClass", "tearDownClass"):
            lines += ["    @classmethod", f"    def {class_kind}(cls):", "        pass"]
        for test in range(tests):
            lines += [f"    def test_{test}(self):", "        pass"]
        lines.append("")
    return "\n".join(lines)


class GroupingTests(unittest.TestCase):
    """Every module shape alone, and beside every module of one class with two tests: modules plain or
    with a module fixture, holding one or two classes, plain, with a class fixture or skipped whole, of
    one or two tests each."""

    def discover(self, folder, case):
        """Writes each module of the case to the folder and discovers them, as the runner does. A second
        module goes in a package, under the first one's file name."""
        package = f"package_{folder.name}"
        (folder / package).mkdir(parents=True)
        (folder / package / "__init__.py").write_text("")
        names = [f"test_shape_{folder.name}", f"{package}.test_shape_{folder.name}"][:len(case)]
        for name, (kind, classes) in zip(names, case):
            (folder / f"{name.replace('.', '/')}.py").write_text(module_text(kind, classes))
        path = list(sys.path)
        try:
            suite = unittest.TestLoader().discover(str(folder), top_level_dir=str(folder))
            loaded = [[test.id() for test in run_in_parallel.flatten(run_in_parallel.load(unit, str(folder)))]
                      for unit in run_in_parallel.units(suite)]
        finally:
            sys.path[:] = path
            for name in [*names, package]:
                sys.modules.pop(name, None)
        return names, loaded

    def test_every_test_runs_once_and_shared_fixtures_stay_in_one_process(self):
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        modules = [shape for kind in MODULE_KINDS for shape in classes_of(kind)]
        beside = [(kind, ((class_kind, 2),)) for kind in MODULE_KINDS for class_kind in CLASS_KINDS]
        cases = [[shape] for shape in modules] + [list(pair) for pair in itertools.product(modules, beside)]
        for case_number, case in enumerate(cases):
            # What each unit's process loads, kept as a list so that a unit started twice shows.
            names, loaded = self.discover(root / str(case_number), case)
            everything = []
            # Ids the rule says must share one process: a module with a fixture, a class with one or skipped whole.
            together = []
            for name, (kind, classes) in zip(names, case):
                ids = [[f"{name}.Class{c}.test_{t}" for t in range(tests)] for c, (_, tests) in enumerate(classes)]
                everything += itertools.chain(*ids)
                if kind != "plain":
                    together.append(set(itertools.chain(*ids)))
                else:
                    together += [set(ids[c]) for c, (class_kind, _) in enumerate(classes) if class_kind != "plain"]
            with self.subTest(case=case):
                self.assertEqual(sorted(itertools.chain(*loaded)), sorted(everything))
                for ids in together:
                    self.assertTrue(any(ids <= set(unit) for unit in loaded), (ids, loaded))


class OutcomeTests(unittest.TestCase):
    """Every pair of test outcomes, in a class run test by test and in one with a shared fixture."""

    def start_folder(self, files, **env):
        """Starts a copy of the runner in a folder that holds it and these files."""
        folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        shutil.copy(RUNNER, folder / RUNNER.name)
        for name, text in files.items():
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_text(text)
        log = folder / "ran.log"
        log.write_text("")
        process = subprocess.Popen(
            [sys.executable, str(folder / RUNNER.name)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            stdin=subprocess.DEVNULL, env={**os.environ, "RAN_LOG": str(log), "FIRSTMATE_VM_TEST_JOBS": "2", **env})
        return process, log

    def finish(self, process, timeout):
        try:
            return process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # The runner's workers run in sessions of their own, so only the runner can stop them, and
            # it kills those that outlive the stop by STOP_SECONDS.
            process.terminate()
            try:
                process.communicate(timeout=2 * run_in_parallel.STOP_SECONDS)
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()
            raise

    def run_folder(self, files):
        """Runs a copy of the runner in a folder that holds it and these files."""
        process, log = self.start_folder(files)
        stdout, stderr = self.finish(process, 60)
        return process.returncode, stdout, stderr, log.read_text().splitlines()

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
                    code, stdout, stderr, ran = self.run_folder(
                        {"test_case.py": f"import atexit, os, unittest\n\nclass Case(unittest.TestCase):\n{fixture}{tests}"})
                    good = all(outcome in GOOD for outcome in outcomes)
                    self.assertEqual(code, 0 if good else 1, stdout + stderr)
                    self.assertEqual(stdout.rstrip().splitlines()[-1].split()[0], "OK" if good else "FAILED")
                    # In one process a test that kills it also stops the tests after it.
                    started = list(outcomes) if holder == "test by test" or "exit" not in outcomes[:1] else outcomes[:1]
                    self.assertEqual(sorted(ran), sorted(f"test_case.Case.test_{n}_{o.replace(' ', '_')}" for n, o in enumerate(started)))
                    # unittest reports on a test only from a process that lives to the end of the run.
                    finished = started if holder == "test by test" or "exit" not in outcomes else ()
                    self.assertEqual(TOTAL.findall(stdout), [str(sum(outcome != "exit" for outcome in finished))])
                    for number, outcome in enumerate(finished):
                        if outcome in ("fail", "error"):
                            self.assertIn(f"test_{number}_{outcome}", stdout)
                    # A process that ends at once on exit skips what was registered to run at exit.
                    if "pass printing a report" in finished and not {"exit", "exit at shutdown"} & set(finished):
                        self.assertIn(FAKE_REPORT, stdout)

    def test_a_test_module_that_cannot_be_imported_fails_the_run_with_its_error(self):
        code, stdout, stderr, ran = self.run_folder({"test_case.py": "import a_module_nobody_wrote\n"})
        self.assertEqual(code, 1, stdout + stderr)
        self.assertIn("ModuleNotFoundError: No module named 'a_module_nobody_wrote'", stdout)
        self.assertEqual(ran, [])

    def test_a_run_without_tests_fails_as_unittest_does(self):
        code, stdout, stderr, ran = self.run_folder({})
        self.assertEqual(code, 5, stdout + stderr)
        self.assertEqual(stdout.rstrip().splitlines()[-1], "NO TESTS RAN")

    def test_a_test_that_skips_itself_while_loading_passes_the_run_as_skipped(self):
        module_skip = "import unittest\n\nraise unittest.SkipTest('needs a tool this computer lacks')\n"
        class_skip = (
            "import unittest\n\nclass Case(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls):\n"
            "        raise unittest.SkipTest('needs a tool this computer lacks')\n\n    def test_it(self):\n        pass\n")
        skips = {
            "as its module is imported": {"test_case.py": module_skip},
            "as its module in a package is imported": {"package/__init__.py": "", "package/test_case.py": module_skip},
            "in its class fixture": {"test_case.py": class_skip},
        }
        for where, files in skips.items():
            with self.subTest(where=where):
                code, stdout, stderr, ran = self.run_folder(files)
                self.assertEqual(code, 0, stdout + stderr)
                self.assertEqual(stdout.rstrip().splitlines()[-1], "OK (skipped=1)")

    def test_stopping_the_run_stops_a_test_that_ignores_the_signal(self):
        folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, folder)
        started = folder / "started"
        os.mkfifo(started)
        # Open for reading and writing, so that opening it does not wait for the test to open it.
        reader = os.open(started, os.O_RDWR | os.O_NONBLOCK)
        self.addCleanup(os.close, reader)
        process, _ = self.start_folder({"test_case.py": (
            "import os, signal, time, unittest\n\nclass Case(unittest.TestCase):\n    def test_it(self):\n"
            "        signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
            "        with open(os.environ['STARTED'], 'w') as started:\n"
            "            started.write(f'{os.getpid()}\\n')\n"
            "        time.sleep(600)\n")}, STARTED=str(started))
        self.addCleanup(lambda: process.poll() is None and (process.kill(), process.communicate()))
        self.assertTrue(select.select([reader], [], [], 60)[0], "the test never started")
        worker = int(os.read(reader, 64))
        process.terminate()
        self.finish(process, 2 * run_in_parallel.STOP_SECONDS)
        self.assertEqual(process.returncode, 128 + signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.kill(worker, 0)


class JobsTests(unittest.TestCase):
    @unittest.skipUnless(hasattr(os, "sched_setaffinity") and len(os.sched_getaffinity(0)) > 1,
                         "needs a computer that can hold a process to fewer processors than it has")
    def test_without_a_number_it_runs_one_test_per_processor_the_process_may_use(self):
        processor = min(os.sched_getaffinity(0))
        env = {key: value for key, value in os.environ.items() if key not in ("FIRSTMATE_VM_TEST_JOBS", "PYTHON_CPU_COUNT")}
        done = subprocess.run(
            [sys.executable, "-c", "import run_in_parallel; print(run_in_parallel.jobs())"], cwd=RUNNER.parent, env=env,
            capture_output=True, text=True, check=True, preexec_fn=lambda: os.sched_setaffinity(0, {processor}))
        self.assertEqual(done.stdout.strip(), "1")


if __name__ == "__main__":
    unittest.main()
