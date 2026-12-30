"""Checks the list runner runs listed tests in order, discovers new test files, and fails when it should."""

import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

leftovers.begin()
RUNNER = ROOT / "scripts/tests/run-test-list.py"
SCRIPTS = ROOT / "scripts"
STEP_TEST = '''import pathlib
import unittest


class Step(unittest.TestCase):
    def test_step(self):
        with pathlib.Path("log.txt").open("a") as log:
            log.write("{name}\\n")
'''


def write_step(folder, name):
    (folder / "tests").mkdir(exist_ok=True)
    (folder / "tests" / f"test_{name}.py").write_text(STEP_TEST.format(name=name))


class RunTestList(unittest.TestCase):
    def run_list(self, lines, folder=None):
        folder = folder or pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        listing = folder / "list.txt"
        listing.write_text("\n".join(lines) + "\n")
        result = subprocess.run([sys.executable, str(RUNNER), str(listing)], cwd=folder, capture_output=True, text=True)
        return result, folder

    def log(self, folder):
        return (folder / "log.txt").read_text().splitlines() if (folder / "log.txt").exists() else []

    def test_runs_each_listed_command_in_order_and_skips_blank_and_comment_lines(self):
        result, folder = self.run_list(["echo one >> log.txt", "", "# not a test", "echo two >> log.txt", "echo three >> log.txt"])
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), ["one", "two", "three"])
        self.assertEqual([line for line in result.stdout.splitlines() if line.startswith("+ ")], ["+ echo one >> log.txt", "+ echo two >> log.txt", "+ echo three >> log.txt"])

    def test_a_failing_command_stops_the_run_with_its_exit_code(self):
        result, folder = self.run_list(["echo one >> log.txt", "exit 3", "echo two >> log.txt"])
        self.assertEqual(result.returncode, 3)
        self.assertEqual(self.log(folder), ["one"])

    def test_a_missing_test_file_fails_and_stops_the_run(self):
        result, folder = self.run_list(["python3 tests/no_such_test.py", "echo later >> log.txt"])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), [])

    def test_a_list_with_no_commands_fails(self):
        result, _ = self.run_list(["", "# nothing listed"])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no commands", result.stderr)

    def test_a_new_test_file_runs_once_after_the_list_without_being_listed(self):
        folder = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        write_step(folder, "discovered")
        result, folder = self.run_list(["echo listed >> log.txt"], folder)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), ["listed", "discovered"])

    def test_a_listed_test_file_runs_once_not_again_by_discovery(self):
        folder = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        write_step(folder, "named")
        result, folder = self.run_list(["python3 -m unittest discover -s tests -p test_named.py"], folder)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), ["named"])

    def test_two_independent_additions_merge_cleanly_and_each_runs_once(self):
        folder = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        git = lambda *args: subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", *args], cwd=folder, check=True, capture_output=True, text=True)
        git("init", "-q")
        git("checkout", "-q", "-b", "base")
        (folder / "tests").mkdir()
        (folder / "tests" / "run-test-list.py").write_text(RUNNER.read_text())
        (folder / "list.txt").write_text("echo base >> log.txt\n")
        git("add", "-A")
        git("commit", "-q", "-m", "base")
        git("checkout", "-q", "-b", "first", "base")
        write_step(folder, "first")
        git("add", "-A")
        git("commit", "-q", "-m", "first addition")
        git("checkout", "-q", "-b", "second", "base")
        write_step(folder, "second")
        git("add", "-A")
        git("commit", "-q", "-m", "second addition")
        git("checkout", "-q", "base")
        git("merge", "-q", "--no-edit", "first")
        git("merge", "-q", "--no-edit", "second")
        result = subprocess.run([sys.executable, "tests/run-test-list.py", "list.txt"], cwd=folder, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.log(folder), ["base", "first", "second"])


if __name__ == "__main__":
    unittest.main()
