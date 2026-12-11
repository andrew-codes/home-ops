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

    def git_script(self):
        tasks = [t for t in self.tasks() if t.get("name") == "Make sure Git for Windows is installed"]
        self.assertEqual(len(tasks), 1)
        return tasks[0]["ansible.windows.win_powershell"]["script"]

    def test_git_install_uses_the_shared_winget_helper(self):
        helper = (APP / "src" / "deployment" / "files" / "winget.ps1").read_text()
        script = self.git_script()
        self.assertIn("lookup('ansible.builtin.file', 'files/winget.ps1')", script)
        self.assertIn("Install-WingetPackage -Winget (Find-Winget) -Id Git.Git", script)
        # One copy of the helper: the playbook includes the file, it does not repeat it.
        self.assertEqual(PLAYBOOK.read_text().count("function Install-WingetPackage"), 0)
        self.assertIn("function Install-WingetPackage", helper)
        for flag in (
            "--accept-source-agreements",
            "--accept-package-agreements",
            "--disable-interactivity",
            "'--source', 'winget'",
            "source update",
            "reset', '--force'",
        ):
            self.assertIn(flag, helper)
        # The reset is only a repair for a failed update.
        self.assertLess(helper.index("source', 'update'"), helper.index("reset', '--force'"))

    def test_git_install_falls_back_to_a_signed_official_installer(self):
        script = self.git_script()
        for text in (
            "api.github.com/repos/git-for-windows/git/releases/latest",
            "64-bit",
            "Get-AuthenticodeSignature",
            "/VERYSILENT",
            "/NORESTART",
        ):
            self.assertIn(text, script)
        self.assertLess(script.index("Get-AuthenticodeSignature"), script.index("Start-Process"))
        self.assertLess(script.index("Test-Path $git"), script.index("Install-WingetPackage -Winget"))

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
