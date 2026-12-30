"""Checks the list runner runs listed commands in order, runs each auto-* test once by path, and fails when it should."""

import os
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
SHELL_STEP = "#!/bin/sh\necho {name} >> log.txt\n"
PYTHON_STEP = "#!{python}\nimport pathlib\npathlib.Path('log.txt').open('a').write('{name}\\n')\n"


def write_step(folder, filename, name, python=sys.executable):
    tests = folder / "tests"
    tests.mkdir(exist_ok=True)
    body = PYTHON_STEP.format(python=python, name=name) if filename.endswith(".py") else SHELL_STEP.format(name=name)
    path = tests / filename
    path.write_text(body)
    path.chmod(0o755)


def temp_folder(test):
    return pathlib.Path(test.enterContext(tempfile.TemporaryDirectory()))


class RunTestList(unittest.TestCase):
    def run_list(self, lines, folder=None):
        folder = folder or temp_folder(self)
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

    def test_an_auto_test_file_runs_once_after_the_list_without_being_listed(self):
        folder = temp_folder(self)
        write_step(folder, "auto-shell.test.sh", "auto-shell")
        result, folder = self.run_list(["echo listed >> log.txt"], folder)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), ["listed", "auto-shell"])

    def test_an_auto_test_file_with_a_space_in_its_name_runs_once_by_its_full_path(self):
        folder = temp_folder(self)
        write_step(folder, "auto-spaced name.sh", "spaced")
        result, folder = self.run_list(["echo listed >> log.txt"], folder)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), ["listed", "spaced"])

    def test_a_failing_auto_test_file_stops_the_next_auto_test_from_running(self):
        folder = temp_folder(self)
        (folder / "tests").mkdir()
        (folder / "tests" / "auto-a-fails.sh").write_text("#!/bin/sh\nexit 3\n")
        (folder / "tests" / "auto-a-fails.sh").chmod(0o755)
        write_step(folder, "auto-b-after.sh", "after")
        result, folder = self.run_list(["echo listed >> log.txt"], folder)
        self.assertEqual(result.returncode, 3)
        self.assertEqual(self.log(folder), ["listed"])

    def test_a_test_file_without_the_auto_prefix_is_not_run_by_the_runner(self):
        folder = temp_folder(self)
        write_step(folder, "test_separate.py", "separate")
        write_step(folder, "strace-check.test.sh", "strace")
        result, folder = self.run_list(["echo listed >> log.txt"], folder)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.log(folder), ["listed"])

    def test_two_independent_additions_in_different_formats_merge_cleanly_and_each_runs_once(self):
        folder = temp_folder(self)
        # Git's own config and hooks are isolated so the commands touch only this scratch repository.
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update({"HOME": str(folder), "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        git = lambda *args: subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args], cwd=folder, env=env, check=True, capture_output=True, text=True)
        git("init", "-q")
        git("checkout", "-q", "-b", "base")
        (folder / "tests").mkdir()
        (folder / "tests" / "run-test-list.py").write_text(RUNNER.read_text())
        (folder / "list.txt").write_text("echo base >> log.txt\n")
        git("add", "-A")
        git("commit", "-q", "-m", "base")
        git("checkout", "-q", "-b", "shell", "base")
        write_step(folder, "auto-shell.test.sh", "shell")
        git("add", "-A")
        git("commit", "-q", "-m", "shell addition")
        git("checkout", "-q", "-b", "python", "base")
        write_step(folder, "auto-python.test.py", "python")
        git("add", "-A")
        git("commit", "-q", "-m", "python addition")
        git("checkout", "-q", "base")
        git("merge", "-q", "--no-edit", "shell")
        git("merge", "-q", "--no-edit", "python")
        result = subprocess.run([sys.executable, "tests/run-test-list.py", "list.txt"], cwd=folder, env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.log(folder), ["base", "python", "shell"])  # auto-* files run in name order


if __name__ == "__main__":
    unittest.main()
