"""Runs deploy's admin tasks on Ubuntu 24.04 accounts and signs in with the password afterwards.

The user's intent: after cloud-init repeats its first-boot steps, which lock the admin password,
deploy makes the admin's password login work again. Each account is a container of its own (the
guest's release) that Ansible reaches as deploy does, over SSH as the admin with a key. Needs
docker and `ansible-playbook`; skipped without them. The first run builds the image
(ubuntu_image.py, needs the network). Run with `python3 -m unittest discover -s tests` from
resources/firstmate-vm.
"""

import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest
import uuid

import ubuntu_image

TASKS = pathlib.Path(__file__).resolve().parent.parent / "src" / "deployment" / "tasks" / "admin-user.yml"
ANSIBLE = shutil.which("ansible-playbook")
DOCKER = shutil.which("docker")
IMAGE = "firstmate-vm-admin-password-test:ubuntu-24.04"
# The account as cloud-init makes it on the first boot: a key, passwordless sudo and no password.
IMAGE_STEPS = """RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
    openssh-server openssl python3 sudo && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --shell /bin/bash dev && mkdir -p /run/sshd \\
    && echo 'dev ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/90-cloud-init-users
"""
START = """install -d -o dev -g dev -m 0700 /home/dev/.ssh
install -o dev -g dev -m 0600 /key.pub /home/dev/.ssh/authorized_keys
exec /usr/sbin/sshd -D"""
PASSWORD = "the one in 1Password"
OLD_PASSWORD = "the one before it"
# Every password the account can have, locked and not. `passwd --lock` is how cloud-init locks it.
STATES = {
    "no password": "passwd --delete dev",
    "no password, locked": "passwd --delete dev && passwd --lock dev",
    "the password": "true",
    "the password, locked": "passwd --lock dev",
    "an older password": f"echo 'dev:{OLD_PASSWORD}' | chpasswd",
    "an older password, locked": f"echo 'dev:{OLD_PASSWORD}' | chpasswd && passwd --lock dev",
}


def docker_usable():
    return bool(DOCKER) and subprocess.run([DOCKER, "info"], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


@unittest.skipUnless(ANSIBLE and docker_usable(), "ansible-playbook or docker is not available")
class AdminPasswordTests(unittest.TestCase):
    def setUp(self):
        ubuntu_image.build(IMAGE, IMAGE_STEPS)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", self.root / "key"], check=True)
        self.containers = {state: f"admin-password-{uuid.uuid4().hex[:12]}" for state in STATES}
        for name in self.containers.values():
            self.docker("run", "--detach", "--rm", "--name", name, "--publish", "127.0.0.1::22",
                        "--volume", f"{self.root / 'key.pub'}:/key.pub:ro", IMAGE, "sh", "-c", START)
            self.addCleanup(subprocess.run, [DOCKER, "rm", "--force", name], capture_output=True)

    def docker(self, *arguments, **options):
        done = subprocess.run([DOCKER, *arguments], capture_output=True, text=True, timeout=120, **options)
        self.assertEqual(done.returncode, 0, done.stderr)
        return done.stdout

    def deploy(self):
        """Runs the admin tasks on every account and returns how many tasks changed each one."""
        (self.root / "play.yml").write_text(
            "- hosts: all\n  become: true\n  gather_facts: false\n  tasks:\n"
            f"    - ansible.builtin.wait_for_connection:\n    - ansible.builtin.import_tasks: {TASKS}\n")
        hosts = {
            name: {"ansible_port": int(self.docker("port", name, "22").rsplit(":", 1)[1])}
            for name in self.containers.values()}
        # .json makes Ansible read it as a YAML inventory.
        (self.root / "inventory.json").write_text(json.dumps({"all": {"hosts": hosts, "vars": {
            "ansible_host": "127.0.0.1",
            "ansible_user": "dev",
            "ansible_python_interpreter": "/usr/bin/python3",
            "ansible_ssh_private_key_file": str(self.root / "key"),
            "ansible_ssh_common_args": "-F /dev/null -o IdentitiesOnly=yes -o IdentityAgent=none"
                                       " -o UserKnownHostsFile=/dev/null -o ControlMaster=no",
            "vm_name": "firstmate",
            "admin_username": "dev",
            "admin_home": "/home/dev",
            "admin_password": PASSWORD,
            "admin_ssh_public_keys": [(self.root / "key.pub").read_text()],
        }}}))
        done = subprocess.run(
            [ANSIBLE, "--inventory", self.root / "inventory.json", "--forks", str(len(STATES)), self.root / "play.yml"],
            capture_output=True, text=True, timeout=600, stdin=subprocess.DEVNULL,
            env={**os.environ, "ANSIBLE_HOME": str(self.root / "home"), "ANSIBLE_LOCAL_TEMP": str(self.root / "tmp"),
                 "ANSIBLE_HOST_KEY_CHECKING": "False", "ANSIBLE_NOCOLOR": "1"})
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        changed = dict(re.findall(r"(?m)^(\S+)\s+: ok=\d+\s+changed=(\d+)", done.stdout))
        return {state: int(changed[name]) for state, name in self.containers.items()}

    def accepted(self, password):
        """Whether each account takes the password, asked as a login is: by PAM, for somebody who is not root."""
        return {
            state: subprocess.run(
                [DOCKER, "exec", "--interactive", "--user", "nobody", name, "su", "dev", "--command", "true"],
                input=password + "\n", capture_output=True, text=True, timeout=60).returncode == 0
            for state, name in self.containers.items()}

    def test_after_a_deploy_the_password_signs_in_whatever_it_was_before_and_locked_or_not(self):
        everywhere = dict.fromkeys(STATES, True)
        nowhere = dict.fromkeys(STATES, False)
        self.deploy()
        for state, name in self.containers.items():
            self.docker("exec", name, "sh", "-c", STATES[state])
        before = self.accepted(PASSWORD)
        self.assertEqual({state for state in STATES if "locked" in state and before[state]}, set())

        self.deploy()
        self.assertEqual(self.accepted(PASSWORD), everywhere)
        self.assertEqual(self.accepted(OLD_PASSWORD), nowhere)

        # The README's "a second run changes nothing".
        self.assertEqual(self.deploy(), dict.fromkeys(STATES, 0))
        self.assertEqual(self.accepted(PASSWORD), everywhere)


if __name__ == "__main__":
    unittest.main()
