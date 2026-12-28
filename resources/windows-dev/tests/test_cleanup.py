"""HOO-1151: native Windows cleanup stops only members of the run it cleans."""

import json
import os
from pathlib import Path
import queue
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

import leftovers

if os.name == "nt":
    import _winapi

leftovers.begin()


BLOCK = "import threading; threading.Event().wait()"
RUN = f"""
import json, os, subprocess, sys, threading, time
sys.path.insert(0, {str(Path(leftovers.__file__).parent)!r})
import leftovers
leftovers.begin()
child = None
if sys.argv[1] != 'owner-only':
    child = subprocess.Popen([sys.executable, '-B', '-c', {BLOCK!r}, *sys.argv[2:]],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
if sys.argv[1] == 'interrupt-cleanup':
    backend = leftovers.windows_processes
    stop_member = backend.stop_member

    def pause_before_last_member(pid, job):
        if pid != child.pid:
            return stop_member(pid, job)
        # Exercise an actual interruption after processing every other member, not a failed API stand-in.
        deadline = time.monotonic() + 5
        while others := backend.job_members(job) - {{os.getpid(), child.pid}}:
            if time.monotonic() >= deadline:
                raise TimeoutError('other job members did not exit')
            for other in others:
                stop_member(other, job)
            threading.Event().wait(0.05)
        print('paused before last member', flush=True)
        threading.Event().wait()

    backend.stop_member = pause_before_last_member
print(json.dumps([os.environ[leftovers.FOLDER], child.pid if child else None]))
sys.stdin.read()
"""


@unittest.skipUnless(os.name == "nt", "native Windows process ownership")
class CleanupTests(unittest.TestCase):
    def setUp(self):
        scope = self.enterContext(tempfile.TemporaryDirectory(prefix="cleanup scope "))
        self.env = {key: val for key, val in os.environ.items() if key not in (leftovers.OWNER, leftovers.FOLDER)}
        self.env.update(TMPDIR=scope, TEMP=scope, TMP=scope)

    def start(self, script, *args):
        process = subprocess.Popen([sys.executable, "-B", "-u", "-c", script, *args], env=self.env,
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.finish, process)
        return process

    @staticmethod
    def finish(process):
        process.stdin.close()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
            raise
        finally:
            process.stdout.close()

    @staticmethod
    def release_child(child):
        try:
            if _winapi.WaitForSingleObject(child, 0) == _winapi.WAIT_TIMEOUT:
                _winapi.TerminateProcess(child, 1)
                if _winapi.WaitForSingleObject(child, 5000) != _winapi.WAIT_OBJECT_0:
                    raise TimeoutError("the test's child did not exit")
        finally:
            _winapi.CloseHandle(child)

    def read_owner(self, owner, message):
        ready = queue.Queue()
        threading.Thread(target=lambda: ready.put(owner.stdout.readline()), daemon=True).start()
        try:
            line = ready.get(timeout=10)
        except queue.Empty:
            self.fail(f"the test owner did not report {message} within ten seconds")
        self.assertTrue(line, f"the test owner exited before reporting {message}")
        return line.rstrip("\n")

    def run_owner(self, *child_arguments, mode="start-child"):
        owner = self.start(RUN, mode, *child_arguments)
        folder, child_pid = json.loads(self.read_owner(owner, "its run folder"))
        child = None
        if mode != "owner-only":
            self.assertIsInstance(child_pid, int)
            # Retain the exact child process even if its owner dies and Windows reuses the PID.
            child = _winapi.OpenProcess(_winapi.SYNCHRONIZE | 0x0001, False, child_pid)  # PROCESS_TERMINATE
            self.addCleanup(self.release_child, child)
            self.assertEqual(_winapi.WaitForSingleObject(child, 0), _winapi.WAIT_TIMEOUT)
        return owner, Path(folder), child

    def assert_child_stopped(self, child):
        self.assertEqual(_winapi.WaitForSingleObject(child, 1000), _winapi.WAIT_OBJECT_0, "the run's child survived cleanup")

    def test_next_run_reaps_abandoned_members_without_touching_a_live_run_or_an_outsider(self):
        abandoned, old, child = self.run_owner()
        argument = str(old / "test output.log")
        active, used, other_child = self.run_owner(argument)
        outsider = self.start("import sys; sys.stdin.read()", argument)
        output = Path(argument)
        output.write_text("abandoned test output\n")
        output.chmod(stat.S_IREAD)
        self.assertIsNone(outsider.poll())
        abandoned.kill()
        abandoned.wait(timeout=5)
        self.assertTrue(old.is_dir(), "abrupt exit must leave the run record for the next run")
        self.assertEqual(_winapi.WaitForSingleObject(child, 0), _winapi.WAIT_TIMEOUT)

        self.run_owner(mode="owner-only")
        self.assertIsNone(outsider.poll(), "the exact run path did not make the outsider a member")
        self.assertIsNone(active.poll())
        self.assertEqual(_winapi.WaitForSingleObject(other_child, 0), _winapi.WAIT_TIMEOUT)
        self.assertTrue(used.is_dir())
        self.assert_child_stopped(child)
        self.assertFalse(old.exists())

    def test_normal_exit_reaps_its_members_without_touching_an_outsider(self):
        ending, folder, child = self.run_owner()
        outsider = self.start("import sys; sys.stdin.read()", str(folder))
        self.assertIsNone(outsider.poll())
        ending.stdin.close()
        self.assertEqual(ending.wait(timeout=10), 0)
        self.assertIsNone(outsider.poll(), "normal cleanup must leave exact-path outsiders alone too")
        self.assert_child_stopped(child)
        self.assertFalse(folder.exists())

    def test_next_run_retries_when_cleanup_is_interrupted_before_its_last_member_exits(self):
        ending, folder, child = self.run_owner(mode="interrupt-cleanup")
        ending.stdin.close()
        self.assertEqual(self.read_owner(ending, "its cleanup checkpoint"), "paused before last member")
        ending.kill()
        ending.wait(timeout=5)
        self.assertEqual(_winapi.WaitForSingleObject(child, 0), _winapi.WAIT_TIMEOUT)
        self.assertTrue((folder / "owner").is_file(), "interrupted cleanup must keep the run record")

        self.run_owner(mode="owner-only")
        self.assert_child_stopped(child)
        self.assertFalse(folder.exists())
