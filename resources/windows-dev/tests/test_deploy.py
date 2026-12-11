"""Checks of src/deployment/deploy.yml that need no Windows host.

The playbook only runs against the guest, so these read it with `ansible-playbook
--list-tasks`: the devtools tasks exist and run in the order they depend on (Git,
then the repos directory, then the clone, then the setup). Skipped without
`ansible-playbook`. Run with `python3 -m unittest discover -s tests` from
resources/windows-dev.
"""

import json
import os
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

    def test_nvidia_runs_before_the_single_reboot_and_the_check(self):
        names = self.names()
        wanted = [
            "Turn User Account Control off",
            "Install the latest NVIDIA Game Ready driver",
            "Install the NVIDIA app",
            "Reboot once when UAC changed or Windows asks for it",
            "Check the NVIDIA driver, the RTX 5080, RDP and UAC",
        ]
        positions = [names.index(name) for name in wanted]
        self.assertEqual(positions, sorted(positions))
        self.assertEqual(sum("Reboot" in n for n in names), 1)

    def tasks(self):
        out = subprocess.run(
            [
                shutil.which("ansible"),
                "localhost",
                "--inventory",
                "localhost,",
                "--connection",
                "local",
                "--module-name",
                "debug",
                "--args",
                'msg={{ lookup("file", playbook) | from_yaml }}',
                "--extra-vars",
                f"playbook={PLAYBOOK}",
            ],
            check=True,
            capture_output=True,
            text=True,
            env={**os.environ, "ANSIBLE_LOCALHOST_WARNING": "false"},
        ).stdout
        plays = json.loads(out[out.index("=>") + 2 :])["msg"]
        return [task for play in plays for task in play["tasks"]]

    def test_rdp_requires_network_level_authentication(self):
        regedit = "ansible.windows.win_regedit"
        settings = [
            task[regedit]
            for task in self.tasks()
            if regedit in task and task[regedit].get("name") == "UserAuthentication"
        ]
        self.assertEqual(len(settings), 1)
        self.assertTrue(settings[0]["path"].lower().endswith("\\winstations\\rdp-tcp"))
        self.assertEqual(str(settings[0]["data"]), "1")
        self.assertEqual(settings[0]["type"], "dword")


if __name__ == "__main__":
    unittest.main()
