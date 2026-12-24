"""Runs src/deployment/tasks/keyring-unlock.yml on localhost against scratch paths.

The intent is HOO-188's and the brief's: deploy installs unlock-keyring and authorizes the
phone's key "as restrict,command=..., so that key can do nothing else"; an empty field
removes it. Needs `ansible-playbook` (skipped without it). Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import getpass
import grp
import itertools
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
ANSIBLE = shutil.which("ansible-playbook")
OPERATOR = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
PHONE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEr5Ql1m6S0D0n4c0mYc2Ck1l3Yk6hXo0m3bqv1xQnD"
NEW_PHONE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPr0yS3k1Vh2tqUu8fGQbX9lNwA7mJcE4dRzO5hKaTs"


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class KeyringUnlockTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        self.home = self.root / "home"
        (self.home / ".ssh").mkdir(parents=True)
        self.keys = self.home / ".ssh" / "authorized_keys"
        self.keys.write_text(f"{OPERATOR}\n")
        self.program = self.root / "unlock-keyring"
        # Ansible looks for `src:` files beside the playbook, where deploy.yml has them.
        (self.root / "files").symlink_to(DEPLOYMENT / "files")
        self.play = self.root / "play.yml"
        self.play.write_text(
            "- hosts: localhost\n  gather_facts: false\n"
            f"  vars_files: ['{DEPLOYMENT / 'vars' / 'main.yml'}']\n"
            "  tasks:\n"
            f"    - ansible.builtin.import_tasks: '{DEPLOYMENT / 'tasks' / 'keyring-unlock.yml'}'\n")

    def run_play(self, phone_key=None):
        variables = {
            "ansible_python_interpreter": sys.executable,
            "admin_username": getpass.getuser(),
            "admin_group": grp.getgrgid(os.getgid()).gr_name,
            "admin_home": str(self.home),
            "system_file_owner": getpass.getuser(),
            "system_file_group": grp.getgrgid(os.getgid()).gr_name,
            "keyring_unlock_program": str(self.program),
        }
        if phone_key:
            variables["phone_unlock_key"] = phone_key
        extra = self.root / "vars.json"
        extra.write_text(json.dumps(variables))
        env = dict(os.environ, ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"), ANSIBLE_HOME=str(self.root / "ansible"),
                   ANSIBLE_NOCOLOR="1", ANSIBLE_LOCALHOST_WARNING="False",
                   ANSIBLE_INVENTORY_UNPARSED_WARNING="False")
        return subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--connection", "local", "--extra-vars", f"@{extra}",
             str(self.play)],
            env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def deploy(self, phone_key=None):
        result = self.run_play(phone_key)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def restricted(self, key):
        return f'restrict,command="{self.program}" {key} phone-unlock'

    def test_installs_the_program_and_enables_the_service(self):
        self.deploy()
        self.assertEqual(self.program.read_text(), (DEPLOYMENT / "files" / "unlock-keyring").read_text())
        self.assertEqual(self.program.stat().st_mode & 0o7777, 0o755)
        units = self.home / ".config" / "systemd" / "user"
        link = units / "default.target.wants" / "firstmate-keyring.service"
        self.assertEqual(os.readlink(link), str(units / "firstmate-keyring.service"))
        self.assertEqual(link.read_text(), (DEPLOYMENT / "files" / "firstmate-keyring.service").read_text())

    def test_the_phone_key_is_added_restricted_and_a_second_run_changes_nothing(self):
        self.deploy(PHONE)
        self.assertEqual(self.keys.read_text(), f"{OPERATOR}\n{self.restricted(PHONE)}\n")
        self.assertIn("changed=0", self.deploy(PHONE).stdout)

    def test_a_new_phone_key_replaces_the_old_one(self):
        self.deploy(PHONE)
        self.deploy(NEW_PHONE)
        self.assertEqual(self.keys.read_text(), f"{OPERATOR}\n{self.restricted(NEW_PHONE)}\n")

    # Intent: an unset field removes every managed phone entry without touching operator keys.
    def test_an_empty_field_removes_the_phone_key_and_leaves_the_others(self):
        self.deploy(PHONE)
        installed = self.keys.read_text().splitlines()[1]
        indents = (indent for size in range(3) for indent in itertools.product(" \t", repeat=size))
        with self.keys.open("a") as keys:
            for indent in indents:
                if indent:
                    keys.write(f"{''.join(indent)}{installed}\n")
        self.deploy()
        self.assertEqual(self.keys.read_text(), f"{OPERATOR}\n")

    def test_refuses_a_phone_key_that_another_line_already_lets_do_more(self):
        for line in (f"{PHONE} by hand", f'command="/bin/sh" {PHONE}'):
            with self.subTest(line=line.split(" ")[0]):
                self.keys.write_text(f"{OPERATOR}\n{line}\n")
                result = self.run_play(PHONE)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("does not restrict it", result.stdout)
                self.assertEqual(self.keys.read_text(), f"{OPERATOR}\n{line}\n")

    def test_a_commented_out_line_with_the_key_does_not_stop_the_deploy(self):
        self.keys.write_text(f"{OPERATOR}\n# {PHONE}\n")
        self.deploy(PHONE)
        self.assertEqual(self.keys.read_text(), f"{OPERATOR}\n# {PHONE}\n{self.restricted(PHONE)}\n")


if __name__ == "__main__":
    unittest.main()
