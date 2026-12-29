"""Runs the devtools tasks of src/deployment/deploy.yml with ansible on localhost: real git
repositories, the real PowerShell under pwsh, and a setup.sh that only prints the commit it runs
from. No host contact.

The user's ask this holds: a deploy that leaves a devtools checkout with local changes unpulled says
so in its output, with the commit it built and how many commits it is behind main. Skipped without
`ansible-playbook` and `pwsh`.
"""

import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

import leftovers
from needs_ansible import needs_ansible
# The module, because importing its test classes by name would run them here again.
import test_deploy
from test_deploy import ANSIBLE, PLAYBOOK, PWSH, plays_of
from test_tailscale import MODULE

leftovers.begin()

FIRST_TASK = "Clone or update the devtools repo"
LAST_TASK = "Set up Infinitary"


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class DevtoolsCheckoutTests(unittest.TestCase):
    """The setup task looks at its job every 30 seconds, so the three guests share one play."""

    GUESTS = ("edited", "broken", "clean")

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        modules = self.root / "collections" / "ansible_collections" / "ansible" / "windows" / "plugins" / "modules"
        modules.mkdir(parents=True)
        (modules / "win_powershell.py").write_text(MODULE)
        (self.root / "stand-ins.ps1").write_text("")
        self.env = dict(
            os.environ,
            ANSIBLE_COLLECTIONS_PATH=str(self.root / "collections"),
            ANSIBLE_PYTHON_INTERPRETER=sys.executable,
            ANSIBLE_LOCAL_TEMP=str(self.root / "ansible-tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
            GIT_CONFIG_GLOBAL="/dev/null",
            GIT_AUTHOR_NAME="dev",
            GIT_AUTHOR_EMAIL="dev@example.com",
            GIT_COMMITTER_NAME="dev",
            GIT_COMMITTER_EMAIL="dev@example.com",
        )
        self.origin = self.root / "devtools.git"
        self.work = self.root / "work"
        self.git("init", "--quiet", "--bare", "--initial-branch", "main", self.origin)
        self.git("clone", "--quiet", self.origin, self.work)
        self.write(self.work / "setup.sh", "git rev-parse --short HEAD\n")
        self.git("-C", self.work, "add", "setup.sh")
        self.install_programs()

    def write(self, path, script):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"#!/bin/sh\n{script}")
        path.chmod(0o755)

    def install_programs(self):
        """What the tasks expect on the guest: Git for Windows, winget and the tools setup.sh installs."""
        programs = self.root / "Program Files"
        self.write(programs / "Git" / "cmd" / "git.exe", 'exec git "$@"\n')
        self.write(programs / "Git" / "bin" / "bash.exe", 'exec bash "$@"\n')
        self.write(self.root / "bin" / "winget.exe", "exit 0\n")
        for tool in test_deploy.DevtoolsTasksTests.DEVTOOLS:
            self.write(programs / "Go" / "bin" / tool, "exit 0\n")

    def git(self, *args):
        return subprocess.run(
            ["git", *map(str, args)], env=self.env, check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL
        ).stdout.strip()

    def push_to_main(self, message):
        self.git("-C", self.work, "commit", "--quiet", "--allow-empty", "--message", message)
        self.git("-C", self.work, "push", "--quiet", "origin", "HEAD:main")
        return self.git("-C", self.work, "rev-parse", "--short", "HEAD")

    def checkout(self, guest):
        return self.root / guest / "developer" / "repos" / "devtools"

    def setup_log(self, guest):
        return (self.root / guest / ".windows-dev" / "devtools-setup.log").read_text().strip()

    def run_play(self):
        (play,) = plays_of(PLAYBOOK)
        names = [task["name"] for task in play["tasks"]]
        tasks = play["tasks"][names.index(FIRST_TASK) : names.index(LAST_TASK)]
        home = f"{self.root}/{{{{ inventory_hostname }}}}"
        guest = {
            "HOME": home,
            "USERPROFILE": home,
            "LOCALAPPDATA": f"{home}/local",
            "ProgramFiles": str(self.root / "Program Files"),
            "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
            "STAND_INS": str(self.root / "stand-ins.ps1"),
        }
        (self.root / "play.yml").write_text(json.dumps([{
            "hosts": "all", "connection": "local", "gather_facts": False,
            "vars": play["vars"], "environment": guest, "tasks": tasks,
        }]))
        (self.root / "files").symlink_to(PLAYBOOK.parent / "files")
        extra = {
            "windows_devtools_url": str(self.origin),
            "windows_repos_dir": "%USERPROFILE%/developer/repos",
            "ansible_user": "dev",
            "ansible_async_dir": f"{home}/async",
        }
        result = subprocess.run(
            [ANSIBLE, "--inventory", ",".join(self.GUESTS) + ",", "--extra-vars", json.dumps(extra), str(self.root / "play.yml")],
            env=self.env, capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=240)
        return result.stdout + result.stderr

    def notice(self, output, guest):
        said = output.partition("TASK [Say that devtools was not pulled]")[2]
        match = re.search(rf"^ok: \[{guest}\] => (\{{.*?^\}})", said, re.MULTILINE | re.DOTALL)
        return " ".join(json.loads(match.group(1))["msg"]) if match else ""

    def test_an_unpulled_checkout_is_named_with_its_commit_and_its_distance_from_main(self):
        first = self.push_to_main("first")
        for guest in ("edited", "clean"):
            self.git("clone", "--quiet", self.origin, self.checkout(guest))
        second = self.push_to_main("second")
        self.git("clone", "--quiet", self.origin, self.checkout("broken"))
        third = self.push_to_main("third")
        (self.checkout("edited") / "notes.md").write_text("mine\n")
        with (self.checkout("broken") / "setup.sh").open("a") as setup:
            setup.write("exit 1\n")

        output = self.run_play()

        self.assertRegex(output, r"(?m)^edited .* failed=0 ", output)
        self.assertEqual(self.setup_log("edited"), first)
        self.assertIn("devtools was NOT pulled", self.notice(output, "edited"), output)
        self.assertIn(f"commit {first} plus those changes, 2 commits behind main.", self.notice(output, "edited"))
        self.assertEqual((self.checkout("edited") / "notes.md").read_text(), "mine\n")

        self.assertRegex(output, r"(?m)^broken .* failed=1 ", output)
        self.assertIn(f"commit {second} plus those changes, 1 commit behind main.", self.notice(output, "broken"))

        self.assertRegex(output, r"(?m)^clean .* failed=0 ", output)
        self.assertEqual(self.setup_log("clean"), third)
        self.assertEqual(self.notice(output, "clean"), "")


if __name__ == "__main__":
    unittest.main()
