"""HOO-1151: native Windows cleanup reaps an ended run without stopping another run or process."""

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()


BLOCK = "import sys; sys.stdin.read()"
RUN = f"""
import json, os, subprocess, sys
sys.path.insert(0, {str(Path(leftovers.__file__).parent)!r})
import leftovers
leftovers.begin()
print(os.environ[leftovers.FOLDER])
child = None
try:
    for request in sys.stdin:
        argument = json.loads(request)
        if argument:
            child = subprocess.Popen([sys.executable, '-B', '-c', {BLOCK!r}, argument], stdin=subprocess.PIPE)
        print(child.poll() is None)
finally:
    if child:
        child.stdin.close()
        child.wait(timeout=5)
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

    def run_owner(self):
        owner = self.start(RUN)
        line = owner.stdout.readline().strip()
        self.assertTrue(line, "the test owner did not report a run folder")
        return owner, Path(line)

    def child_alive(self, owner, new_argument=None):
        owner.stdin.write(json.dumps(new_argument) + "\n")
        owner.stdin.flush()
        return owner.stdout.readline().strip() == "True"

    def test_next_run_only_stops_processes_owned_by_the_ended_run(self):
        abandoned, old = self.run_owner()
        active, used = self.run_owner()
        self.assertTrue(self.child_alive(active, str(old / "notes.log")))
        output = old / "test output.log"
        output.write_text("abandoned test output\n")
        output.chmod(stat.S_IREAD)

        cases = {
            "folder argument": (str(old), True),
            "option value": (f"--config={old / 'test config.json'}", True),
            "path using forward slashes": ((old / "config.json").as_posix(), True),
            "same basename in another directory": (str(old.parent / "archive" / old.name / "config.json"), False),
            "folder with a longer name": (str(old.with_name(old.name + "2") / "config.json"), False),
            "relative path": (str(Path(old.name) / "config.json"), False),
            "path that leaves the folder": (str(old / ".." / "config.json"), False),
            "active run path": (str(used / "config.json"), False),
        }
        probes = {name: self.start(BLOCK, argument) for name, (argument, _) in cases.items()}
        self.assertTrue(all(probe.poll() is None for probe in probes.values()))
        abandoned.kill()
        abandoned.wait(timeout=5)
        self.assertTrue(old.is_dir(), "abrupt exit must leave the abandoned run for the next run")

        self.run_owner()
        self.assertFalse(old.exists(), "the next run removes the abandoned folder")
        self.assertTrue(used.is_dir())
        self.assertTrue(self.child_alive(active), "the active run's child mentions the abandoned path but must stay alive")
        for name, (_, stopped) in cases.items():
            with self.subTest(argument=name):
                probe = probes[name]
                if stopped:
                    self.assertEqual(probe.wait(timeout=5), 1)
                else:
                    self.assertIsNone(probe.poll())
