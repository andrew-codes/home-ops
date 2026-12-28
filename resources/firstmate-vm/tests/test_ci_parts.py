"""CI runs this project's Python tests in parts (ci_parts.py); no test may fall between them.

The rules, which no green part may break. Every test, new ones included, runs in exactly one part,
found by discovery rather than by a list. Tests that share a class or module fixture (setUpClass,
setUpModule and their teardowns) run in one process, so the fixture is set up once. A part counts
what unittest's results say, whatever the tests print, and fails whenever a test fails, errors or
ends its process before unittest reported. FixtureTests and OutcomeTests go through every case up
to a bound. Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import collections
import concurrent.futures
import itertools
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

import ci_parts
import leftovers
import run_in_parallel

leftovers.begin()

TESTS = pathlib.Path(__file__).resolve().parent

FRESH = {
    "test_fresh.py": textwrap.dedent('''
        import unittest

        class Base(unittest.TestCase):
            def test_inherited(self):
                pass

        class Child(Base):
            def test_own(self):
                pass

        class Asynchronous(unittest.IsolatedAsyncioTestCase):
            async def test_awaits(self):
                pass

        class WithImage(unittest.TestCase):
            @classmethod
            def setUpClass(cls):
                pass

            def test_one(self):
                pass

            def test_two(self):
                pass

            def test_three(self):
                pass
    '''),
}
FRESH_IDS = sorted([
    "test_fresh.Base.test_inherited",
    "test_fresh.Child.test_inherited",
    "test_fresh.Child.test_own",
    "test_fresh.Asynchronous.test_awaits",
    "test_fresh.WithImage.test_one",
    "test_fresh.WithImage.test_two",
    "test_fresh.WithImage.test_three",
])
# Real classes that build an image once in setUpClass.
REAL_FIXTURE_CLASSES = ["test_gcx.GcxTests", "test_unlock_keyring.UnlockKeyringTests"]


def standard_discovery_ids(directory):
    """The ids stock `unittest discover` finds, read without ci_parts."""
    def ids(suite):
        for item in suite:
            yield from ids(item) if isinstance(item, unittest.TestSuite) else [item.id()]
    return sorted(ids(unittest.TestLoader().discover(str(directory), top_level_dir=str(directory))))


def standard_discovery_ids_with(fresh):
    """Stock discovery of the real tests and the fresh file together."""
    return standard_discovery_ids(TESTS) + standard_discovery_ids(fresh)


class CiPartsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # One directory for the class: a module name can be imported from one place only.
        cls.fresh = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.fresh.cleanup)
        cls.addClassCleanup(lambda: sys.modules.pop("test_fresh", None))
        for name, source in FRESH.items():
            (pathlib.Path(cls.fresh.name) / name).write_text(source)

    def ids_in_parts(self, found, parts, processes):
        return [i for part in range(parts) for i in ci_parts.part_ids(found, part, parts, processes)]

    def test_every_test_stock_discovery_finds_runs_in_exactly_one_part(self):
        found = ci_parts.discover()
        # Every split from 1 part of 1 process to 6 parts of 5 processes.
        for parts, processes in [(p, q) for p in range(1, 7) for q in range(1, 6)]:
            with self.subTest(parts=parts, processes=processes):
                self.assertEqual(sorted(self.ids_in_parts(found, parts, processes)), standard_discovery_ids(TESTS))

    def test_a_freshly_added_test_file_is_discovered_and_runs_in_exactly_one_part(self):
        found = ci_parts.discover(pathlib.Path(self.fresh.name))
        self.assertEqual(sorted(i for i, _ in found), FRESH_IDS)
        for parts, processes in [(4, 4), (2, 3)]:
            with self.subTest(parts=parts, processes=processes):
                self.assertEqual(sorted(self.ids_in_parts(found, parts, processes)), FRESH_IDS)

    def test_a_class_with_set_up_class_stays_in_one_process(self):
        # Its image is built once per process that runs it, up to ten minutes each.
        found = ci_parts.discover(pathlib.Path(self.fresh.name))
        found += [(i, u) for i, u in ci_parts.discover() if u in REAL_FIXTURE_CLASSES]
        every = ci_parts.assign(found, 16)
        for cls in ["test_fresh.WithImage", *REAL_FIXTURE_CLASSES]:
            with self.subTest(cls=cls):
                expected = sorted(i for i in standard_discovery_ids_with(self.fresh.name) if i.startswith(cls + "."))
                together = [ids for units in every for unit, ids in units if unit == cls]
                self.assertEqual(together, [expected])


def write_app(files):
    """A throwaway project whose tests folder holds the CI runner and these files."""
    app = pathlib.Path(tempfile.mkdtemp())
    (app / "tests").mkdir()
    for module in (ci_parts, run_in_parallel, leftovers):
        shutil.copy(module.__file__, app / "tests" / f"{module.__name__}.py")
    for name, text in files.items():
        (app / "tests" / name).write_text(text)
    return app


def start_part(app, part, parts, processes, **env):
    """Starts the command a CI job runs."""
    return subprocess.Popen(
        [sys.executable, "tests/ci_parts.py", "--part", str(part), "--parts", str(parts), "--processes", str(processes)],
        cwd=app, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        env={**os.environ, **env})


LOG = """\
import os, unittest

def log(what):
    with open(os.environ["RAN_LOG"], "a") as file:
        file.write(what + "\\n")
"""
MODULE_FIXTURES = ("", "setUpModule", "tearDownModule")
CLASS_FIXTURES = ("", "setUpClass", "tearDownClass", "inherited setUpClass")


def shape_text(module, module_fixture, class_fixtures):
    """A test module in which each fixture and test logs that it ran: the text, and what the log should hold."""
    lines, expected = [LOG], []
    if module_fixture:
        lines.append(f"def {module_fixture}(): log('{module}.{module_fixture}')\n")
        expected.append(f"{module}.{module_fixture}")
    for number, fixture in enumerate(class_fixtures):
        base, name = "unittest.TestCase", f"Class{number}"
        if fixture:
            holder = f"Base{number}" if fixture.startswith("inherited") else name
            method = fixture.split()[-1]
            body = f"    @classmethod\n    def {method}(cls): log(f'{module}.{{cls.__name__}}.{method}')\n"
            expected.append(f"{module}.{name}.{method}")
            if holder != name:
                lines.append(f"class {holder}(unittest.TestCase):\n{body}")
                base, body = holder, ""
        else:
            body = ""
        # Two tests, the fewest that two processes could split.
        tests = "".join(f"    def test_{test}(self): log(self.id())\n" for test in range(2))
        expected += [f"{module}.{name}.test_{test}" for test in range(2)]
        lines.append(f"class {name}({base}):\n{body}{tests}")
    return "\n".join(lines), expected


class FixtureTests(unittest.TestCase):
    """Every module with or without a module fixture that holds one or two classes, each with or without
    a class fixture of its own or an inherited one, all in one folder that CI's own split runs, beside a
    module that skips itself as it is imported, which discovery finds as one skipped test."""

    def test_each_shared_fixture_is_set_up_once_over_all_parts(self):
        shapes = [(module_fixture, classes) for module_fixture in MODULE_FIXTURES for count in (1, 2)
                  for classes in itertools.product(CLASS_FIXTURES, repeat=count)]
        files, expected = {}, []
        for number, shape in enumerate(shapes):
            text, logged = shape_text(f"test_shape_{number}", *shape)
            files[f"test_shape_{number}.py"] = text
            expected += logged
        files["test_skipped.py"] = "import unittest\nraise unittest.SkipTest('skipped on purpose')\n"
        app = write_app(files)
        self.addCleanup(shutil.rmtree, app)
        log = app / "ran.log"
        started = [start_part(app, part, 4, 4, RAN_LOG=str(log)) for part in range(4)]
        outputs = [process.communicate()[0] for process in started]
        self.assertEqual([process.returncode for process in started], [0] * 4, "\n".join(outputs))
        self.assertEqual(collections.Counter(log.read_text().split()), collections.Counter(expected))
        counted = [re.findall(r"^part \d of 4: ran (\d+) tests, skipped (\d+)$", output, re.M)[0] for output in outputs]
        tests = 2 * sum(len(classes) for _, classes in shapes)
        self.assertEqual([sum(map(int, column)) for column in zip(*counted)], [tests + 1, 1])


PRINTED = "\nRan 7 tests in 0.0s\n\nOK (skipped=3)\n\nSlowest test durations\n----\n99.000s made up\n"
# How a test can end, what it runs to end so, and whether unittest gets to report on it.
OUTCOMES = {
    "pass": ("pass", True),
    "fail": ("self.fail('broken on purpose')", True),
    "error": ("raise RuntimeError('broken on purpose')", True),
    "skip": ("self.skipTest('skipped on purpose')", True),
    "print_a_report": (f"print({PRINTED!r})", True),
    "exit_3": ("os._exit(3)", False),
    # Nothing but unittest's result, missing here and a failure below, says that these two did not pass.
    "exit_0": ("os._exit(0)", False),
    "exit_0_after_failing": ("atexit.register(os._exit, 0); self.fail('broken on purpose')", True),
    # After unittest reported OK, as a crash while the interpreter shuts down would.
    "exit_3_at_shutdown": ("atexit.register(os._exit, 3)", True),
}
GOOD = ("pass", "skip", "print_a_report")


class OutcomeTests(unittest.TestCase):
    """Every pair of ways a test can end, one in a class without a fixture and one in a class with one:
    a part runs the two in different ways."""

    def run_pair(self, pair):
        plain, fixture = pair
        app = write_app({"test_case.py": (
            "import atexit, os, unittest\n\n"
            f"class Plain(unittest.TestCase):\n    def test_{plain}(self): {OUTCOMES[plain][0]}\n\n"
            "class Fixture(unittest.TestCase):\n    @classmethod\n    def setUpClass(cls): pass\n"
            f"    def test_{fixture}(self): {OUTCOMES[fixture][0]}\n")})
        self.addCleanup(shutil.rmtree, app)
        process = start_part(app, 0, 1, 1)
        output = process.communicate()[0]
        return process.returncode, output

    def test_a_part_counts_and_judges_by_unittests_results(self):
        pairs = list(itertools.product(OUTCOMES, repeat=2))
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            runs = list(pool.map(self.run_pair, pairs))
        for (plain, fixture), (code, output) in zip(pairs, runs):
            with self.subTest(plain=plain, fixture=fixture):
                self.assertEqual(code, 0 if plain in GOOD and fixture in GOOD else 1, output)
                reported = [f"test_{outcome} (test_case.{name}.test_{outcome})"
                            for name, outcome in (("Plain", plain), ("Fixture", fixture)) if OUTCOMES[outcome][1]]
                summary = output.rpartition("::endgroup::")[2]
                self.assertEqual(
                    re.findall(r"^part 1 of 1: ran (\d+) tests, skipped (\d+)(?:; .*: (\d+))?$", summary, re.M),
                    [(str(len(reported)), str((plain, fixture).count("skip")), str(2 - len(reported)) if len(reported) < 2 else "")])
                slowest = summary.partition("slowest tests in ")[2].partition("tests kept together in ")[0]
                self.assertCountEqual(re.findall(r"^ +[\d.]+s (.+)$", slowest, re.M), reported)
                if "print_a_report" in (plain, fixture):
                    self.assertIn(PRINTED, output)
                for outcome, heading in (("fail", "FAIL"), ("exit_0_after_failing", "FAIL"), ("error", "ERROR")):
                    if outcome in (plain, fixture):
                        self.assertRegex(output, rf"(?m)^{heading}: test_{outcome} ")


if __name__ == "__main__":
    unittest.main()
