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

    def test_devtools_setup_is_logged_checked_and_not_judged_by_a_pipeline(self):
        win_powershell = "ansible.windows.win_powershell"
        scripts = [
            task[win_powershell]["script"]
            for task in self.tasks()
            if task.get("name") == "Install and configure devtools"
        ]
        self.assertEqual(len(scripts), 1)
        script = scripts[0]
        self.assertIn("devtools-setup.log", script)
        # bash writes the log itself, so $LASTEXITCODE is bash's exit code, not a pipeline stage's.
        self.assertIn("> \"\"`$HOME/.windows-dev/devtools-setup.log\"\" 2>&1", script)
        self.assertIn("$code = $LASTEXITCODE", script)
        for tool in ("volta", "go", "nvim", "jq", "yq", "wezterm"):
            self.assertRegex(script, rf"'{tool}'")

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


NVIDIA_APP_PS1 = APP / "src" / "deployment" / "files" / "nvidia-app.ps1"


@unittest.skipUnless(PWSH, "pwsh is not installed")
class WaitNvidiaAppInstallTests(unittest.TestCase):
    """Runs files/nvidia-app.ps1 under pwsh with a real `sleep` process as the installer."""

    def run_wait(self, installer_seconds, entry=True, exe=True, ui=False, deadline_seconds=30):
        with tempfile.TemporaryDirectory() as tmp:
            app_exe = pathlib.Path(tmp) / "nvidia-app"
            if exe:
                shutil.copy(shutil.which("sleep"), app_exe)
                app_exe.chmod(0o755)
            script = (
                f". '{NVIDIA_APP_PS1}'\n"
                "$ErrorActionPreference = 'Stop'\n"
                f"$p = Start-Process -FilePath '{shutil.which('sleep')}' -ArgumentList '{installer_seconds}' -PassThru\n"
                + (f"$ui = Start-Process -FilePath '{app_exe}' -ArgumentList '60' -PassThru\n" if ui else "$ui = $null\n")
                + "try {\n"
                f"  $r = Wait-NvidiaAppInstall -Installer $p -AppExe '{app_exe}' -PollSeconds 1 "
                f"-Deadline (Get-Date).AddSeconds({deadline_seconds}) "
                f"-GetInstalled {{ if ({'$true' if entry else '$false'}) {{ [pscustomobject]@{{ DisplayVersion = '1.2.3' }} }} }}\n"
                "  Write-Output \"RESULT=$($r.DisplayVersion)\"\n"
                "} catch { Write-Output \"THROWN=$($_.Exception.Message)\" }\n"
                "Start-Sleep -Milliseconds 500\n"
                "$p.Refresh()\n"
                "Write-Output \"INSTALLER_EXITED=$($p.HasExited)\"\n"
                "if ($ui) { $ui.Refresh(); Write-Output \"UI_EXITED=$($ui.HasExited)\" }\n"
                "Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue\n"
                "if ($ui) { Stop-Process -Id $ui.Id -Force -ErrorAction SilentlyContinue }\n"
            )
            return subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, text=True).stdout

    def test_returns_the_entry_once_the_installer_exited_and_the_app_is_in_place(self):
        self.assertIn("RESULT=1.2.3", self.run_wait(1))

    def test_fails_when_the_installer_is_still_running_at_the_limit_and_leaves_it_alone(self):
        out = self.run_wait(60, deadline_seconds=2)
        self.assertIn("THROWN=The NVIDIA app installer", out)
        self.assertIn("still running at the time limit", out)
        self.assertNotIn("RESULT=", out)
        self.assertIn("INSTALLER_EXITED=False", out)

    def test_fails_when_the_installer_exited_without_the_uninstall_entry(self):
        out = self.run_wait(1, entry=False)
        self.assertIn("not registered in Add/Remove Programs", out)
        self.assertNotIn("RESULT=", out)

    def test_fails_when_the_installer_exited_without_the_app_executable(self):
        out = self.run_wait(1, exe=False)
        self.assertIn("is missing", out)
        self.assertNotIn("RESULT=", out)

    def test_stops_the_app_ui_but_not_the_installer(self):
        out = self.run_wait(3, ui=True)
        self.assertIn("UI_EXITED=True", out)
        self.assertIn("RESULT=1.2.3", out)


if __name__ == "__main__":
    unittest.main()
