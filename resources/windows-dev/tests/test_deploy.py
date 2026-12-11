"""Checks of src/deployment/deploy.yml that need no Windows host.

The playbook only runs against the guest, so these read it with `ansible-playbook
--list-tasks`: the devtools tasks exist and run in the order they depend on (Git,
then the repos directory, then the clone, then the setup). Skipped without
`ansible-playbook`. Run with `python3 -m unittest discover -s tests` from
resources/windows-dev.
"""

import pathlib
import shutil
import subprocess
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "deploy.yml"
ANSIBLE = shutil.which("ansible-playbook")


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class DevtoolsTasksTests(unittest.TestCase):
    def names(self):
        out = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", "--extra-vars", "windows_timezone=UTC", str(PLAYBOOK)],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        return [line.split("TAGS:")[0].strip() for line in out.splitlines() if "TAGS:" in line]

    def test_devtools_tasks_run_in_dependency_order(self):
        names = self.names()
        wanted = [
            "Make sure Git for Windows is installed",
            "Create the repos directory",
            "Clone or update the devtools repo",
            "Install and configure devtools",
        ]
        positions = [names.index(name) for name in wanted]
        self.assertEqual(positions, sorted(positions))

    def test_repos_live_under_the_users_developer_repos(self):
        text = PLAYBOOK.read_text()
        self.assertIn(r"%USERPROFILE%\developer\repos", text)
        self.assertIn("https://github.com/andrew-codes/devtools.git", text)


if __name__ == "__main__":
    unittest.main()
