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
import json, os, subprocess, sys
sys.path.insert(0, {str(Path(leftovers.__file__).parent)!r})
import leftovers
leftovers.begin()
child = None
if sys.argv[1] == 'start-child':
    child = subprocess.Popen([sys.executable, '-B', '-c', {BLOCK!r}, *sys.argv[2:]],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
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

    def run_owner(self, *child_arguments, start_child=True):
        owner = self.start(RUN, "start-child" if start_child else "owner-only", *child_arguments)
        ready = queue.Queue()
        threading.Thread(target=lambda: ready.put(owner.stdout.readline()), daemon=True).start()
        try:
            line = ready.get(timeout=10)
        except queue.Empty:
            self.fail("the test owner did not report its run folder within ten seconds")
        self.assertTrue(line, "the test owner exited before reporting its run folder")
        folder, child_pid = json.loads(line)
        child = None
        if start_child:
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

        self.run_owner(start_child=False)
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
