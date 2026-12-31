"""Runs src/deployment/tasks/rclone.yml on localhost with a stand-in `nix-store`, linking from a scratch folder.

Needs `ansible-playbook`. Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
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
from needs_ansible import needs_ansible

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
ANSIBLE = shutil.which("ansible-playbook")
PINNED = re.search(r"(?m)^rclone_store_path: (.+)$", (DEPLOYMENT / "vars" / "main.yml").read_text()).group(1)
PLAY = f"""- hosts: all
  gather_facts: false
  vars_files:
    - {DEPLOYMENT}/vars/main.yml
  tasks:
    - ansible.builtin.import_tasks: {DEPLOYMENT}/tasks/rclone.yml
"""
# As the real one leaves the link, which also protects the path from garbage collection.
NIX_STORE = """#!/bin/sh
[ "$1 $3" = "--realise --add-root" ] && ln -sfn "$2" "$4"
"""


@needs_ansible
class RcloneTests(unittest.TestCase):
    """Intent: the scripted deployment keeps rclone, for the job that restores from the offsite backup, at one
    pinned version."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        self.link = self.root / "rclone"
        (self.root / "nix-store").write_text(NIX_STORE)
        (self.root / "nix-store").chmod(0o755)
        (self.root / "play.yml").write_text(PLAY)

    def deploy(self):
        variables = {
            "ansible_connection": "local", "ansible_python_interpreter": sys.executable,
            "ansible_remote_tmp": str(self.root / "remote"),
            "nix_binary": str(self.root / "nix"), "rclone_link": str(self.link),
        }
        done = subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(self.root / "play.yml")],
            env=dict(
                os.environ, ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
                ANSIBLE_NOCOLOR="1"),
            capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return done.stdout

    def test_the_full_deploy_includes_it(self):
        listed = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", str(DEPLOYMENT / "deploy.yml")],
            capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL).stdout
        self.assertIn("Keep the pinned rclone in the Nix store", listed)

    def test_a_deploy_links_the_pinned_build_and_the_next_one_changes_nothing(self):
        for before in (None, "/nix/store/00000000000000000000000000000000-rclone-1.75.0"):
            with self.subTest(before=before):
                self.link.unlink(missing_ok=True)
                if before:
                    self.link.symlink_to(before)
                self.assertRegex(self.deploy(), r"\bchanged=1\b")
                self.assertEqual(os.readlink(self.link), PINNED)
                self.assertRegex(self.deploy(), r"\bchanged=0\b")


if __name__ == "__main__":
    unittest.main()
