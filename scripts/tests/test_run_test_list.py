"""Checks the list runner runs each listed test in order and stops at the first failure."""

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


class RunTestList(unittest.TestCase):
    def run_list(self, lines):
        folder = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        listing = folder / "list.txt"
        listing.write_text("\n".join(lines) + "\n")
        result = subprocess.run([sys.executable, str(RUNNER), str(listing)], cwd=folder, capture_output=True, text=True)
        return result.returncode, folder

    def test_runs_each_listed_command_in_order_and_skips_blank_and_comment_lines(self):
        code, folder = self.run_list(["echo one >> log.txt", "", "# not a test", "echo two >> log.txt", "echo three >> log.txt"])
        self.assertEqual(code, 0)
        self.assertEqual((folder / "log.txt").read_text().splitlines(), ["one", "two", "three"])

    def test_a_failing_command_stops_the_run_with_its_exit_code(self):
        code, folder = self.run_list(["echo one >> log.txt", "exit 3", "echo two >> log.txt"])
        self.assertEqual(code, 3)
        self.assertEqual((folder / "log.txt").read_text().splitlines(), ["one"])

    def test_a_missing_test_file_fails_and_stops_the_run(self):
        code, folder = self.run_list(["python3 tests/no_such_test.py", "echo later >> log.txt"])
        self.assertNotEqual(code, 0)
        self.assertFalse((folder / "log.txt").exists())


if __name__ == "__main__":
    unittest.main()
