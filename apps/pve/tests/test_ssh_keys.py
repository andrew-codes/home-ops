"""Runs the real SSH key tasks (tasks/ssh.yml, tasks/ssh-hardening.yml) with ansible-playbook.

The tasks write to /root and /etc, so the test copies the task file with its paths moved
into a temp directory, the owner set to the current user, and `sshd` a stand-in that
reports the key-only settings. Everything else is the real task text: the key checks,
the per-key authorization loop, and the read-back that stops the play before password
logins go off. Intent: HOO-3, several operator keys in proxmox-ssh-key/public, one per
line, each authorized for admin and root, and no password hardening without all of them.
Needs `ansible-playbook` (skipped without it).
"""

import getpass
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
TASKS = APP / "src" / "deploy" / "tasks"
ANSIBLE = shutil.which("ansible-playbook")

# Disposable keys made with ssh-keygen; no private half is kept.
ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto"
ECDSA = (
    "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/"
    "NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4="
)
# The second comment holds template markers: Ansible must copy it, not evaluate it.
KEYS = [f"{ED} andrew: laptop's key", f"{ECDSA} {{{{ 7 * 7 }}}} {{% if x %}}"]
EXISTING = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItheexistingkeynotinthelist other@host"

SSHD_T = "\n".join(
    [
        "pubkeyauthentication yes",
        "passwordauthentication no",
        "kbdinteractiveauthentication no",
        "permitrootlogin without-password",
    ]
)


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class SshKeyTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        sshd = bin_dir / "sshd"
        sshd.write_text(f"#!/bin/sh\n[ \"$1\" = -T ] && printf '%s\\n' '{SSHD_T}'\nexit 0\n")
        sshd.chmod(0o755)
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )
        self.admin_keys = self.root / "admin" / ".ssh" / "authorized_keys"
        self.root_keys = self.root / "rootssh" / "authorized_keys"
        self.dropin = self.root / "00-pve-hardening.conf"

    def blocks(self, task_file, names, drop_root_key=None):
        text = (TASKS / task_file).read_text()
        parts = re.split(r"(?m)^(?=- name: )", text)
        chosen = [p for p in parts if any(p.startswith(f"- name: {n}") for n in names)]
        self.assertEqual(len(chosen), len(names), "a task the test selects was renamed")
        me = getpass.getuser()
        out = "".join(chosen)
        out = out.replace("/home/{{ pve_admin_user }}/.ssh", str(self.root / "admin" / ".ssh"))
        out = out.replace("/root/.ssh", str(self.root / "rootssh"))
        out = out.replace("/etc/ssh/sshd_config.d/00-pve-hardening.conf", str(self.dropin))
        out = out.replace("/usr/sbin/sshd", "sshd")
        out = re.sub(r"(?m)^\s*validate: .*\n", "", out)
        out = re.sub(r"(?m)^\s*notify: .*\n", "", out)
        out = re.sub(r"(?m)^(\s*)(owner|group): .*$", lambda m: f"{m[1]}{m[2]}: {me}", out)
        if drop_root_key is not None:
            # Simulates a key that did not land: the add step skips the first or last key.
            piece = {"first": "ssh_public_keys[1:]", "last": "ssh_public_keys[:-1]"}[drop_root_key]
            out = out.replace('loop: "{{ ssh_public_keys }}"', f'loop: "{{{{ {piece} }}}}"')
            self.assertIn(piece, out)
        return out

    def run_tasks(self, tasks_text, keys):
        playbook = self.root / "play.yml"
        indented = "".join(("    " + l if l.strip() else l) for l in tasks_text.splitlines(True))
        playbook.write_text(
            "- hosts: localhost\n  connection: local\n  gather_facts: no\n"
            "  vars: {pve_admin_user: andrew}\n  tasks:\n" + indented
        )
        extra = self.root / "vars.json"
        extra.write_text(json.dumps({"ansible_python_interpreter": sys.executable, "ssh_public_keys": [{"__ansible_unsafe": k} for k in keys]}))
        return subprocess.run(
            [ANSIBLE, "-i", "localhost,", "-e", f"@{extra}", str(playbook)],
            env=self.env, capture_output=True, text=True, cwd=str(self.root),
        )

    ADMIN = ["Check that the operator's public keys", "Ensure the admin user's ~/.ssh exists", "Ensure the operator's SSH public keys are authorized for the admin user"]
    ROOT = None

    def hardening(self, **kw):
        text = (TASKS / "ssh-hardening.yml").read_text()
        names = re.findall(r"(?m)^- name: (.*)$", text)
        return self.blocks("ssh-hardening.yml", names, **kw)

    def test_every_key_is_authorized_for_the_admin_user_once_and_old_keys_stay(self):
        self.admin_keys.parent.mkdir(parents=True)
        self.admin_keys.write_text(EXISTING + "\n")
        tasks = self.blocks("ssh.yml", self.ADMIN)
        first = self.run_tasks(tasks, KEYS)
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertEqual(self.admin_keys.read_text().splitlines(), [EXISTING, *KEYS])
        second = self.run_tasks(tasks, KEYS)
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertEqual(self.admin_keys.read_text().splitlines(), [EXISTING, *KEYS])
        self.assertIn("changed=0", second.stdout)

    def test_one_key_behaves_as_before(self):
        result = self.run_tasks(self.blocks("ssh.yml", self.ADMIN), [ECDSA])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.admin_keys.read_text().splitlines(), [ECDSA])

    def test_a_private_key_line_or_an_empty_list_is_refused_before_a_write(self):
        for keys in ([], ["-----BEGIN OPENSSH PRIVATE KEY-----"], [ED, "AAAA no type"]):
            result = self.run_tasks(self.blocks("ssh.yml", self.ADMIN), keys)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.admin_keys.exists())

    def test_hardening_authorizes_every_key_for_root_then_turns_passwords_off(self):
        result = self.run_tasks(self.hardening(), KEYS)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.root_keys.read_text().splitlines(), KEYS)
        self.assertIn("PasswordAuthentication no", self.dropin.read_text())

    def test_hardening_runs_again_with_an_unrelated_key_already_on_root(self):
        self.root_keys.parent.mkdir(parents=True)
        self.root_keys.write_text(EXISTING + "\n")
        for _ in range(2):
            result = self.run_tasks(self.hardening(), KEYS)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(self.root_keys.read_text().splitlines(), [EXISTING, *KEYS])

    def test_hardening_stops_before_password_logins_go_off_when_a_key_is_missing(self):
        # Intent: HOO-3. Either end of the list, with an unrelated key already on root.
        for dropped, landed in (("last", KEYS[:-1]), ("first", KEYS[1:])):
            with self.subTest(dropped=dropped):
                self.root_keys.parent.mkdir(parents=True, exist_ok=True)
                self.root_keys.write_text(EXISTING + "\n")
                self.dropin.unlink(missing_ok=True)
                result = self.run_tasks(self.hardening(drop_root_key=dropped), KEYS)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Password logins stay on", result.stdout + result.stderr)
                self.assertEqual(self.root_keys.read_text().splitlines(), [EXISTING, *landed])
                self.assertFalse(self.dropin.exists())

    # Intent: HOO-529 part multi-node-deploy. On a Proxmox VE node /root/.ssh/authorized_keys is
    # a link into /etc/pve/priv, which is the cluster file system. It does not let a file be
    # replaced by a rename in its directory, so the stand-in is a directory nobody can write to
    # holding a file its owner can: only an in-place write reaches the file.
    def link_root_keys_into(self, directory, existing=EXISTING):
        directory.mkdir(parents=True)
        target = directory / "authorized_keys"
        target.write_text(existing + "\n")
        target.chmod(0o600)
        self.root_keys.parent.mkdir(parents=True)
        self.root_keys.symlink_to(target)
        directory.chmod(0o555)
        self.addCleanup(directory.chmod, 0o755)
        return target

    @unittest.skipIf(os.geteuid() == 0, "root can write into any directory")
    def test_hardening_writes_the_keys_through_a_link_into_a_directory_that_cannot_take_a_rename(self):
        target = self.link_root_keys_into(self.root / "priv")
        for _ in range(2):
            result = self.run_tasks(self.hardening(), KEYS)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(target.read_text().splitlines(), [EXISTING, *KEYS])
            self.assertTrue(self.root_keys.is_symlink())
            self.assertEqual(self.root_keys.resolve(), target.resolve())
        self.assertIn("PasswordAuthentication no", self.dropin.read_text())

    def test_hardening_keeps_a_link_to_a_file_in_a_writable_directory_too(self):
        target = self.link_root_keys_into(self.root / "priv")
        (self.root / "priv").chmod(0o755)
        result = self.run_tasks(self.hardening(), KEYS)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(self.root_keys.is_symlink())
        self.assertEqual(target.read_text().splitlines(), [EXISTING, *KEYS])

    @unittest.skipIf(os.geteuid() == 0, "root can write into any directory")
    def test_hardening_stops_with_passwords_on_when_the_link_target_cannot_be_written(self):
        target = self.link_root_keys_into(self.root / "priv")
        target.chmod(0o400)
        result = self.run_tasks(self.hardening(), KEYS)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.dropin.exists())


if __name__ == "__main__":
    unittest.main()
