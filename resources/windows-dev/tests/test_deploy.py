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
import tempfile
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

    def test_nvidia_app_install_does_not_wait_on_the_installer_process(self):
        # The installer process lingers after the app is installed, so the task must decide
        # by the installed state, bound the wait, and stop what the installer left behind.
        scripts = [
            task["ansible.windows.win_powershell"]["script"]
            for task in self.tasks()
            if task.get("name") == "Install the NVIDIA app"
        ]
        self.assertEqual(len(scripts), 1)
        script = scripts[0]
        self.assertNotIn("-Wait", script)
        self.assertIn("-PassThru", script)
        self.assertIn("AddMinutes(20)", script)
        self.assertIn("Stop-Process", script)
        self.assertIn("'-s', '-noreboot'", script)
        self.assertLess(script.index("return"), script.index("Invoke-WebRequest -Uri $m.Value"))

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


WINGET_PS1 = APP / "src" / "deployment" / "files" / "winget.ps1"
PWSH = shutil.which("pwsh")

FAKE_WINGET = """#!/bin/sh
# Fake winget: logs each call; `install` pops its exit code from $FAKE_DIR/install_codes.
echo "$*" >> "$FAKE_DIR/calls"
case "$1" in
  source)
    if [ "$2" = update ]; then exit "$(cat "$FAKE_DIR/update_code")"; fi
    exit 0 ;;
  install)
    code=$(head -n 1 "$FAKE_DIR/install_codes")
    sed -i.bak 1d "$FAKE_DIR/install_codes"
    echo "install output $code"
    exit "$code" ;;
esac
exit 0
"""


@unittest.skipUnless(PWSH, "pwsh is not installed")
class InstallWingetPackageTests(unittest.TestCase):
    """Runs files/winget.ps1 under pwsh against a fake winget executable.

    POSIX exit codes are 8 bit, so the fake reports the winget "sources failed"
    condition as 75 and the test points $script:WingetSourcesFailed at it.
    """

    SOURCES_FAILED = 75

    def run_install(self, update_code, install_codes):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            fake = tmp / "winget"
            fake.write_text(FAKE_WINGET)
            fake.chmod(0o755)
            (tmp / "update_code").write_text(str(update_code))
            (tmp / "install_codes").write_text("".join(f"{c}\n" for c in install_codes))
            (tmp / "calls").write_text("")
            script = (
                f". '{WINGET_PS1}'\n"
                f"$script:WingetSourcesFailed = {self.SOURCES_FAILED}\n"
                "$ErrorActionPreference = 'Stop'\n"
                "try {\n"
                f"  $r = Install-WingetPackage -Winget '{fake}' -Id Git.Git -Attempts 3 -DelaySeconds 0\n"
                "  Write-Output \"RESULT=$r\"\n"
                "} catch { Write-Output \"THROWN=$($_.Exception.Message)\" }\n"
            )
            out = subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-Command", script],
                capture_output=True,
                text=True,
                env={**os.environ, "FAKE_DIR": str(tmp)},
            ).stdout
            calls = (tmp / "calls").read_text().splitlines()
            return out, calls

    def installs(self, calls):
        return [c for c in calls if c.startswith("install ")]

    def test_installs_from_the_winget_source_unattended(self):
        out, calls = self.run_install(0, [0])
        self.assertIn("RESULT=True", out)
        (install,) = self.installs(calls)
        for flag in ("--id Git.Git", "--exact", "--silent", "--source winget", "--accept-package-agreements", "--disable-interactivity"):
            self.assertIn(flag, install)

    def test_retries_when_the_sources_fail_to_open_then_succeeds(self):
        out, calls = self.run_install(0, [self.SOURCES_FAILED, 0])
        self.assertIn("RESULT=True", out)
        self.assertEqual(len(self.installs(calls)), 2)

    def test_returns_false_so_the_caller_can_fall_back_when_sources_never_open(self):
        out, calls = self.run_install(0, [self.SOURCES_FAILED] * 3)
        self.assertIn("RESULT=False", out)
        self.assertEqual(len(self.installs(calls)), 3)

    def test_returns_false_without_installing_when_the_source_cannot_be_updated(self):
        out, calls = self.run_install(1, [])
        self.assertIn("RESULT=False", out)
        self.assertEqual(self.installs(calls), [])
        self.assertIn("source reset --force", "\n".join(calls))

    def test_any_other_install_failure_throws_without_retrying(self):
        out, calls = self.run_install(0, [3])
        self.assertIn("THROWN=winget install Git.Git failed (exit code 3)", out)
        self.assertNotIn("RESULT=", out)
        self.assertEqual(len(self.installs(calls)), 1)


if __name__ == "__main__":
    unittest.main()
