"""Runs src/deployment/kernel-limits.yml, the play of `nx run firstmate-vm:kernel-limits`, on localhost.

A stand-in takes the place of `sysctl` and the drop-in is a scratch file, so the kernel this
runs on keeps its limit. The tasks themselves belong to resources/k8s, whose jest tests cover
their edge cases; this checks what the guest gets from them. Skipped without `ansible-playbook`,
and as root, where a missed stand-in would change this computer. Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "kernel-limits.yml"
ANSIBLE = shutil.which("ansible-playbook")
SETTING = "fs.inotify.max_user_instances"
# -w sets the live value, -p loads a file into it, and any other call reads it.
SYSCTL = """#!/bin/sh
case "$1" in
  -w) echo "${2#*=}" > "$LIVE" ;;
  -p) sed -n 's/.*=//p' "$2" > "$LIVE" ;;
  *) cat "$LIVE" ;;
esac
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
@unittest.skipIf(os.geteuid() == 0, "as root this could change the limit of the computer it runs on")
class KernelLimitsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        self.live = self.root / "live"
        self.live.write_text("128\n")
        self.drop_in = self.root / "90-inotify.conf"
        (self.root / "bin").mkdir()
        sysctl = self.root / "bin" / "sysctl"
        sysctl.write_text(SYSCTL)
        sysctl.chmod(0o755)

    def run_play(self):
        variables = {
            "ansible_connection": "local", "ansible_become": False,
            "ansible_python_interpreter": sys.executable, "inotify_sysctl_file": str(self.drop_in)}
        done = subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(PLAYBOOK)],
            env=dict(
                os.environ, PATH=f"{self.root / 'bin'}:{os.environ['PATH']}", LIVE=str(self.live),
                ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"), ANSIBLE_NOCOLOR="1"),
            capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return int(re.search(r"changed=(\d+)", done.stdout).group(1))

    def test_the_guest_gets_8192_instances_now_and_at_boot_and_a_second_run_changes_nothing(self):
        # Intent: the kernel default of 128 ran out, so k3s test containers could not start.
        self.assertGreater(self.run_play(), 0)
        self.assertEqual(self.live.read_text(), "8192\n")
        self.assertEqual(self.drop_in.read_text(), f"{SETTING}=8192\n")
        self.assertEqual(self.run_play(), 0)


if __name__ == "__main__":
    unittest.main()
