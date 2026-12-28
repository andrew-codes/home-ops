"""Runs deploy's admin tasks on Ubuntu 24.04 accounts and signs in with the password afterwards.

The user's intent: after cloud-init repeats its first-boot steps, which lock the admin password,
deploy makes the admin's password login work again. Another test checks that neither the password
nor its hash is ever in a file Ansible stages on this computer, which a killed run would leave
behind. Each account is a container of its own (the guest's release) that Ansible reaches as
deploy does, over SSH as the admin with a key. Needs
`ansible-playbook` and docker (skipped without docker). The first run builds the image
(ubuntu_image.py, needs the network). Run with `python3 -m unittest discover -s tests` from
resources/firstmate-vm.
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
import uuid

import leftovers
from needs_ansible import needs_ansible
import ubuntu_image

leftovers.begin()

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
# Stand-in sftp for Ansible's file copies. Without pipelining, Ansible writes a module and
# its arguments to a temporary file on this computer and copies it to the guest with sftp;
# this keeps a copy of each such file, then lets the real sftp copy it.
SFTP = f"""#!{sys.executable}
import os, shlex, shutil, subprocess, sys
batch = sys.stdin.buffer.read()
staged = os.environ["STAGED_MODULES"]
for line in batch.decode().splitlines():
    words = shlex.split(line)
    if words[:1] == ["put"]:
        shutil.copy(words[1], os.path.join(staged, f"{{len(os.listdir(staged)):03d}}-{{os.path.basename(words[2])}}"))
sys.exit(subprocess.run([{json.dumps(shutil.which("sftp"))}, *sys.argv[1:]], input=batch).returncode)
"""


def docker_usable():
    return bool(DOCKER) and subprocess.run([DOCKER, "info"], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


@needs_ansible
@unittest.skipUnless(docker_usable(), "docker is not available")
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

    def deploy(self, variables=None, environment=None):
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
            **(variables or {}),
        }}}))
        done = subprocess.run(
            [ANSIBLE, "--inventory", self.root / "inventory.json", "--forks", str(len(STATES)), self.root / "play.yml"],
            capture_output=True, text=True, timeout=600, stdin=subprocess.DEVNULL,
            env={**os.environ, "ANSIBLE_HOME": str(self.root / "home"), "ANSIBLE_LOCAL_TEMP": str(self.root / "tmp"),
                 "ANSIBLE_HOST_KEY_CHECKING": "False", "ANSIBLE_NOCOLOR": "1", **(environment or {})})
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

    # A kill or a power cut while Ansible copies a staged module leaves its temporary file
    # on this computer, with the task's arguments in it.
    def test_neither_the_password_nor_its_hash_is_staged_in_a_file_on_this_computer(self):
        staged = self.root / "staged"
        staged.mkdir()
        sftp = self.root / "sftp"
        sftp.write_text(SFTP)
        sftp.chmod(0o755)
        self.deploy({"ansible_sftp_executable": str(sftp), "ansible_ssh_transfer_method": "sftp"},
                    {"STAGED_MODULES": str(staged)})
        hashes = {self.docker("exec", name, "getent", "shadow", "dev").split(":")[1]
                  for name in self.containers.values()}
        self.assertTrue(all(value.startswith("$6$") for value in hashes), hashes)
        self.assertEqual(self.accepted(PASSWORD), dict.fromkeys(STATES, True))
        modules = sorted(staged.iterdir())
        # The other admin tasks still send their modules as files, so the copies work.
        self.assertNotEqual(modules, [])
        self.assertEqual(
            [module.name for module in modules
             if any(value in module.read_text(errors="replace") for value in {PASSWORD, *hashes})],
            [])


if __name__ == "__main__":
    unittest.main()
