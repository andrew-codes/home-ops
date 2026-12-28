"""Runs src/deployment/tasks/git-lfs.yml on localhost, installing into a scratch folder.

The archive is made here with the release's layout, so the test needs no network. The program in it
answers `version` with the line that Git LFS prints. Skipped without `ansible-playbook`. Run with
`python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import getpass
import grp
import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
ANSIBLE = shutil.which("ansible-playbook")
PINNED = re.search(r'(?m)^git_lfs_version: "(.+)"$', (DEPLOYMENT / "vars" / "main.yml").read_text()).group(1)
OLDER = "3.7.1"
PLAY = f"""- hosts: all
  gather_facts: false
  vars_files:
    - {DEPLOYMENT}/vars/main.yml
  tasks:
    - ansible.builtin.import_tasks: {DEPLOYMENT}/tasks/git-lfs.yml
"""


def program(version):
    return f"#!/bin/sh\n[ \"$1\" = version ] && echo 'git-lfs/{version} (GitHub; linux amd64; go 1.27.3; git a662a6db)'\n"


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class GitLfsTests(unittest.TestCase):
    """Intent: deploy installs git-lfs for the tests that need it, at a pinned version and checksum
    like kind, op and the Collector."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        self.installed = self.root / "bin"
        self.installed.mkdir()
        self.git_lfs = self.installed / "git-lfs"
        self.archive = self.root / "release.tar.gz"
        self.release(program(PINNED))
        self.sha256 = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        (self.root / "play.yml").write_text(PLAY)

    def release(self, git_lfs):
        with tarfile.open(self.archive, "w:gz") as release:
            for name, text, mode in (
                ("README.md", "# Git Large File Storage\n", 0o644),
                ("git-lfs", git_lfs, 0o755),
                ("install.sh", "#!/usr/bin/env bash\n", 0o755),
            ):
                member = tarfile.TarInfo(f"git-lfs-{PINNED}/{name}")
                member.size, member.mode = len(text), mode
                release.addfile(member, io.BytesIO(text.encode()))

    def deploy(self):
        variables = {
            "ansible_connection": "local", "ansible_become": False, "ansible_python_interpreter": sys.executable,
            "ansible_remote_tmp": str(self.root / "remote"),
            "git_lfs_archive_url": self.archive.as_uri(), "git_lfs_archive_sha256": self.sha256,
            "git_lfs_install_dir": str(self.installed),
            "system_file_owner": getpass.getuser(), "system_file_group": grp.getgrgid(os.getgid()).gr_name,
        }
        return subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), str(self.root / "play.yml")],
            env=dict(
                os.environ, ANSIBLE_HOME=str(self.root / "home"), ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
                ANSIBLE_NOCOLOR="1"),
            capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def version(self):
        return subprocess.run([self.git_lfs, "version"], capture_output=True, text=True, check=True).stdout.split()[0]

    def test_the_full_deploy_includes_it(self):
        listed = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", str(DEPLOYMENT / "deploy.yml")],
            capture_output=True, text=True, check=True, stdin=subprocess.DEVNULL).stdout
        self.assertIn("Install only the git-lfs binary", listed)

    def test_a_deploy_installs_only_the_binary_and_the_next_one_changes_nothing(self):
        first = self.deploy()
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertEqual([path.name for path in self.installed.iterdir()], ["git-lfs"])
        self.assertEqual(self.version(), f"git-lfs/{PINNED}")
        # Gone, so a deploy that downloads again fails.
        self.archive.unlink()
        second = self.deploy()
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertRegex(second.stdout, r"\bchanged=0\b")

    def test_a_moved_pin_replaces_the_installed_version(self):
        self.git_lfs.write_text(program(OLDER))
        self.git_lfs.chmod(0o755)
        done = self.deploy()
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(self.version(), f"git-lfs/{PINNED}")

    def test_an_archive_with_another_checksum_is_refused_and_the_installed_version_stays(self):
        self.git_lfs.write_text(program(OLDER))
        self.git_lfs.chmod(0o755)
        # Whole, so that only the checksum tells it from the pinned one.
        self.release(program(PINNED) + "# not what the project released\n")
        done = self.deploy()
        self.assertNotEqual(done.returncode, 0, done.stdout)
        self.assertIn("The checksum for", done.stdout)
        self.assertEqual(self.version(), f"git-lfs/{OLDER}")


if __name__ == "__main__":
    unittest.main()
