"""CI runs this project's Python tests in parts (ci_parts.py); no test may fall between them.

The rule is the task's: every test, new ones included, runs in exactly one part, found by
discovery rather than by a list. Run with `python3 -m unittest discover -s tests` from
resources/firstmate-vm.
"""

import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

import ci_parts
import leftovers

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


# The real decorators' shapes: a class that needs the Docker daemon, and the class that runs only in
# the guest test_otel_collector.py starts.
NEEDS_DOCKER = textwrap.dedent('''
    import shutil
    import unittest

    @unittest.skipUnless(shutil.which("docker-this-runner-lacks"), "docker is not available")
    class NeedsDocker(unittest.TestCase):
        def test_starts_a_container(self):
            pass

    class Plain(unittest.TestCase):
        def test_runs(self):
            pass
''')
GUEST_ONLY = textwrap.dedent('''
    import os
    import unittest

    @unittest.skipUnless(os.environ.get("FIRSTMATE_TEST_GUEST") == "1", "runs inside the disposable Ubuntu guest")
    class OtelCollectorPackageGuestTests(unittest.TestCase):
        def test_installs(self):
            pass

        def test_refuses(self):
            pass

    class Plain(unittest.TestCase):
        def test_runs(self):
            pass
''')


class SkipsFailThePartTests(unittest.TestCase):
    """Review finding: Nx stores a passing part for reuse, so a part passes only when every test ran.

    Each case runs a copy of ci_parts.py as CI does, beside a folder of tests in place of the real ones."""

    def run_part(self, files, env=None):
        with tempfile.TemporaryDirectory() as folder:
            tests = pathlib.Path(folder, "tests")
            tests.mkdir()
            shutil.copy(TESTS / "ci_parts.py", tests)
            for name, source in files.items():
                (tests / name).write_text(source)
            return subprocess.run([sys.executable, str(tests / "ci_parts.py"), "--part", "0", "--parts", "1", "--processes", "1"],
                                  text=True, capture_output=True, env={**os.environ, **(env or {})})

    def test_a_test_that_skips_for_a_missing_tool_fails_the_part(self):
        done = self.run_part({"test_needs_docker.py": NEEDS_DOCKER})
        self.assertEqual(1, done.returncode, done.stdout + done.stderr)
        self.assertIn("1 tests that do not run only in the guest skipped", done.stdout)
        self.assertIn("  test_needs_docker.NeedsDocker.test_starts_a_container\n", done.stdout)

    def test_a_skip_outside_the_guest_fails_the_part_even_when_the_guest_tests_ran(self):
        # Review finding: counting skips let this one stand in for the guest tests that did not skip.
        done = self.run_part({"test_deploy.py": GUEST_ONLY, "test_needs_docker.py": NEEDS_DOCKER}, {"FIRSTMATE_TEST_GUEST": "1"})
        self.assertEqual(1, done.returncode, done.stdout + done.stderr)
        self.assertIn("ran 5 tests, skipped 1", done.stdout)
        self.assertIn("  test_needs_docker.NeedsDocker.test_starts_a_container\n", done.stdout)

    def test_the_tests_that_run_only_in_the_guest_may_skip(self):
        done = self.run_part({"test_deploy.py": GUEST_ONLY})
        self.assertEqual(0, done.returncode, done.stdout + done.stderr)
        self.assertIn("ran 3 tests, skipped 2", done.stdout)


if __name__ == "__main__":
    unittest.main()
