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

    def test_rdp_keeps_network_level_authentication_and_no_pci_id(self):
        text = PLAYBOOK.read_text()
        self.assertIn("UserAuthentication", text)
        self.assertNotIn("DEV_2", text)
        self.assertNotRegex(text, r"[0-9a-f]{2}:[0-9a-f]{2}\.[0-9]")


if __name__ == "__main__":
    unittest.main()
