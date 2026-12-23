"""Tests of scripts/bin/check-test-inputs.py against real strace logs.

Intent: the check must report a tracked file a test reads outside its inputs, and only that.
"""

import importlib.util
import os
import pathlib
import subprocess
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


class TraceTargetTests(unittest.TestCase):
    # A target with several commands is only audited when each one has a trace: a command that
    # left none contributes no reads, so everything it reads would look declared.
    def run_target(self, shell):
        spec = {"commands": ["echo one", "echo two"]}
        return check.trace_target("p:test", spec, command=["sh", "-c", shell])

    def test_a_run_where_every_command_started_passes(self):
        _reads, passed = self.run_target("sh -c 'echo one'; sh -c 'echo two'")
        self.assertTrue(passed)

    def test_a_run_where_one_command_never_started_is_rejected(self):
        _reads, passed = self.run_target("sh -c 'echo one'")
        self.assertFalse(passed)

    def test_a_run_that_fails_after_every_command_started_is_rejected(self):
        _reads, passed = self.run_target("sh -c 'echo one'; sh -c 'echo two'; exit 1")
        self.assertFalse(passed)


if __name__ == "__main__":
    unittest.main()
