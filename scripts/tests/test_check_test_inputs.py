"""Tests of scripts/bin/check-test-inputs.py against real strace logs.

Intent: the check must report a tracked file a test reads outside its inputs, and only that.
"""

import importlib.util
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_test_inputs", HERE.parent / "bin" / "check-test-inputs.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def trace(workdir, command):
    """Runs `sh -c <command>` under strace as Nx does, inside an outer shell that is not the task."""
    log = pathlib.Path(workdir) / "strace.log"
    outer = f"cat {workdir}/outer-only.txt; sh -c '{command}'"
    subprocess.run(
        ["strace", "-f", "-y", "-s", "4096", "-qq", "-e", f"trace={check.TRACED}", "-o", str(log), "sh", "-c", outer],
        cwd=workdir,
        check=True,
        capture_output=True,
    )
    return check.read_accesses(log.read_text().splitlines(), workdir, {command})[0]


class ReadAccessesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = os.path.realpath(self.tmp.name)
        os.makedirs(f"{self.dir}/sub")
        for name in ("outer-only.txt", "in-cwd.txt", "sub/in-sub.txt", "sibling.txt"):
            pathlib.Path(self.dir, name).write_text("x")

    def paths(self, command):
        return {p for p, kind in trace(self.dir, command) if kind != "write" and p.startswith(self.dir)}

    def test_a_relative_read_resolves_against_the_working_directory(self):
        self.assertIn(f"{self.dir}/in-cwd.txt", self.paths("cat in-cwd.txt"))

    def test_a_read_after_cd_resolves_against_the_new_directory(self):
        paths = self.paths("cd sub && cat in-sub.txt && cat ../sibling.txt")
        self.assertIn(f"{self.dir}/sub/in-sub.txt", paths)
        self.assertIn(f"{self.dir}/sibling.txt", paths)

    def test_a_read_by_a_child_process_counts(self):
        self.assertIn(f"{self.dir}/in-cwd.txt", self.paths("sh -c \"cat in-cwd.txt\""))

    def test_a_file_the_command_writes_is_not_a_read(self):
        self.assertNotIn(f"{self.dir}/written.txt", self.paths("echo hi > written.txt"))

    def test_what_the_outer_process_reads_is_not_the_tasks(self):
        self.assertNotIn(f"{self.dir}/outer-only.txt", self.paths("cat in-cwd.txt"))


class UndeclaredFilesTests(unittest.TestCase):
    def test_only_tracked_files_outside_the_inputs_are_gaps(self):
        root = str(check.ROOT) + os.sep
        reads = [
            (root + "apps/a/declared.txt", "read"),
            (root + "apps/b/undeclared.txt", "read"),
            (root + "apps/b/untracked-output.txt", "read"),
            (root + ".yarn/cache/pkg.zip", "read"),
            ("/usr/lib/libc.so", "read"),
        ]
        tracked = {"apps/a/declared.txt", "apps/b/undeclared.txt", ".yarn/cache/pkg.zip"}
        self.assertEqual(["apps/b/undeclared.txt"], check.undeclared_files(reads, {"apps/a/declared.txt"}, tracked))


class ExecModeTests(unittest.TestCase):
    """The task wrapper against the real strace and the real Nx inputs of string-utils:test.

    A rejected audit must be a failed task: Nx stores a result only for a task that succeeded, so
    an unaudited pass can never be replayed. The fixture reads one tracked file inside the
    project and one tracked file of another project, which string-utils does not declare."""

    cwd = check.ROOT / "packages" / "string-utils"
    own = "package.json"
    other = "../../apps/pve/project.json"

    def run_task(self, command, audit=True):
        env = {**os.environ, "NX_TASK_TARGET_PROJECT": "string-utils", "NX_TASK_TARGET_TARGET": "test", "NX_NO_CLOUD": "true"}
        env.pop("NX_CLOUD_ACCESS_TOKEN", None)
        if audit:
            env["AUDIT_TEST_INPUTS"] = "1"
        return subprocess.run(
            [sys.executable, str(check.ROOT / "scripts/bin/check-test-inputs.py"), "--exec", command],
            cwd=self.cwd, env=env, text=True, capture_output=True,
        )

    def test_a_pass_that_reads_only_declared_files_succeeds(self):
        self.assertEqual(0, self.run_task(f"cat {self.own}").returncode)

    def test_a_pass_that_reads_an_undeclared_file_fails_the_task(self):
        result = self.run_task(f"cat {self.own} {self.other}")
        self.assertEqual(1, result.returncode)
        self.assertIn("apps/pve/project.json", result.stderr)

    def test_a_failing_command_keeps_its_exit_status(self):
        self.assertEqual(3, self.run_task("exit 3").returncode)

    def test_without_a_token_or_a_request_the_command_runs_unaudited(self):
        self.assertEqual(0, self.run_task(f"cat {self.other}", audit=False).returncode)


if __name__ == "__main__":
    unittest.main()
