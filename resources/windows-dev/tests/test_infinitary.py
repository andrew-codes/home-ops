"""Checks of the Infinitary steps: src/deployment/files/infinitary.ps1 under pwsh with
stand-ins for Windows, and the tasks that run it. No host contact.

The user's ask these hold: home-ops' deploy installs Infinitary on windows-dev from the
checked stable release, never downgrading; a daily 11 PM Eastern updater stops the work
cleanly rather than killing a crewmate; autologon keeps the password out of logs; and one
target runs only these steps.
"""

import json
import pathlib
import shutil
import subprocess
import tempfile
import unittest

import leftovers
from test_deploy import ANSIBLE, plays_of

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
SCRIPT = DEPLOYMENT / "files" / "infinitary.ps1"
PWSH = shutil.which("pwsh")


def key(version):
    """Orders a version as the rule reads it: a prerelease comes before its stable release."""
    number, _, prerelease = version.partition("-")
    return (*map(int, number.split(".")), 0 if prerelease else 1)


@unittest.skipUnless(PWSH, "pwsh is not installed")
class ScriptTests(unittest.TestCase):
    def pwsh(self, body):
        with tempfile.TemporaryDirectory() as tmp:
            harness = pathlib.Path(tmp) / "harness.ps1"
            harness.write_text(f". '{SCRIPT}'\n$StateDir = '{tmp}'\n$WorkDir = '{tmp}'\n{body}\n")
            done = subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=240)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return done.stdout

    def test_every_version_pair_installs_only_a_newer_release(self):
        numbers = [f"{a}.{b}.{c}" for a in (0, 1, 10) for b in (0, 2, 10) for c in (0, 9, 10)]
        installed = [None] + numbers + [f"{n}-alpha.1" for n in numbers]
        pairs = [(i, latest) for i in installed for latest in numbers]
        cases = json.dumps(pairs)
        out = self.pwsh(f"""
function Get-CheckedInstaller {{ 'installer' }}
function Suspend-Work {{ }}
function Resume-Work {{ }}
function Install-Infinitary {{ $script:installs++; $script:have = $script:latest }}
function Get-InfinitaryInstall {{ if ($script:have) {{ [pscustomobject]@{{ Version = $script:have }} }} }}
function Get-LatestStable {{ [pscustomobject]@{{ Version = $script:latest }} }}
foreach ($pair in ('{cases}' | ConvertFrom-Json)) {{
  $script:have = $pair[0]; $script:latest = $pair[1]; $script:installs = 0
  $null = Update-Infinitary
  $script:installs
}}
""")
        got = [int(line) for line in out.split()]
        want = [int(i is None or key(latest) > key(i)) for i, latest in pairs]
        self.assertEqual(len(got), len(pairs))
        wrong = [(p, g) for p, g, w in zip(pairs, got, want) if g != w]
        self.assertEqual(wrong, [])

    def test_an_unreadable_installed_version_installs_nothing(self):
        out = self.pwsh("""
function Get-InfinitaryInstall { [pscustomobject]@{ Version = 'nightly' } }
function Get-LatestStable { [pscustomobject]@{ Version = '1.0.0' } }
function Get-CheckedInstaller { 'DOWNLOADED' }
function Install-Infinitary { 'INSTALLED' }
try { Update-Infinitary } catch { "THROWN $($_.Exception.Message)" }
""")
        self.assertIn("THROWN Cannot read the installed version 'nightly'", out)
        self.assertNotIn("INSTALLED", out)

    # The release's own .sha256 line: the digest, two spaces, the file name.
    def test_an_installer_is_kept_only_when_it_matches_its_published_sha256(self):
        out = self.pwsh("""
$good = [byte[]](0..31)
$sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($good)).Replace('-', '').ToLower()
$release = [pscustomobject]@{ Name = 'Infinitary-test-setup.exe'; Url = 'u'; ChecksumUrl = 'c'; Version = '1.0.0' }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing)
  if ($Uri -eq 'c') { Set-Content -Path $OutFile -Value "$script:published  Infinitary-test-setup.exe" }
  else { [IO.File]::WriteAllBytes($OutFile, $script:served) } }
function Try-Get { try { $f = Get-CheckedInstaller $release; Remove-Item $f; 'kept' } catch {
  if (Test-Path (Join-Path ([IO.Path]::GetTempPath()) $release.Name)) { 'left' } else { 'refused' } } }
$script:published = $sha
$script:served = $good; "good $(Try-Get)"
foreach ($i in 0..31) { $script:served = [byte[]]$good.Clone(); $script:served[$i] = $script:served[$i] -bxor 1; "flip $(Try-Get)" }
foreach ($n in 0..31) { $script:served = [byte[]]@($good | Select-Object -First $n); "cut $(Try-Get)" }
$script:served = [byte[]]($good + 0); "longer $(Try-Get)"
$script:served = $good; $script:published = 'Not Found'; "nosum $(Try-Get)"
""")
        lines = out.split("\n")
        self.assertEqual(lines[0], "good kept")
        refused = [line for line in lines[1:] if line]
        self.assertEqual(len(refused), 32 + 32 + 2)
        self.assertEqual({line.split()[1] for line in refused}, {"refused"})

    # A work run and its task, stood in by variables: the run ends once run-stop.json is read.
    WORK = """
$script:state = 'Ready'; $script:alive = $true; $script:calls = @()
function Get-ScheduledTask { [pscustomobject]@{ State = $script:state } }
function Disable-ScheduledTask { $script:state = 'Disabled'; $script:calls += 'disable' }
function Enable-ScheduledTask { $script:state = 'Ready'; $script:calls += 'enable' }
function Start-ScheduledTask { $script:calls += 'start' }
function Get-WorkRun { if ($script:alive) { if ($script:ends -and (Test-Path (Join-Path $WorkDir 'run-stop.json'))) { $script:alive = $false }; 'run' } }
function Stop-Process { $script:calls += 'KILL' }
$StopLimitSeconds = 3; $TurnLimitSeconds = 3
function Get-InfinitaryInstall { [pscustomobject]@{ Version = $script:have } }
function Get-LatestStable { [pscustomobject]@{ Version = '0.8.19' } }
function Get-CheckedInstaller { 'installer' }
function Install-Infinitary { $script:calls += "install alive=$($script:alive)"; $script:have = '0.8.19' }
$script:have = '0.8.18'
"""

    def test_the_work_is_stopped_before_the_install_and_started_after_it(self):
        out = self.pwsh(self.WORK + """
$script:ends = $true
$null = Update-Infinitary
$script:calls -join ','
$bytes = [IO.File]::ReadAllBytes((Join-Path $WorkDir 'run-stop.json'))
"first=$([char]$bytes[0])"
([Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json).at -ne $null
""")
        self.assertEqual(out.split(), ["disable,install", "alive=False,enable,start", "first={", "True"])

    def test_a_run_that_does_not_stop_is_not_killed_and_nothing_is_installed(self):
        out = self.pwsh(self.WORK + """
$script:ends = $false
try { $null = Update-Infinitary } catch { "THROWN $($_.Exception.Message)" }
$script:calls -join ','
""")
        self.assertIn("THROWN Infinitary's work did not stop", out)
        self.assertEqual(out.split("\n")[1], "disable,enable,start")

    def test_a_running_turn_is_waited_for_before_the_stop(self):
        out = self.pwsh(self.WORK + """
$script:ends = $true
$task = New-Item -ItemType Directory -Path (Join-Path $WorkDir 'tasks/abc')
Set-Content (Join-Path $task 'state.json') '{"turn":1,"seq":4,"kept":4,"closed":false,"running":{"turn":1,"orderId":"o"}}'
$clock = [Diagnostics.Stopwatch]::StartNew()
$null = Update-Infinitary
"waited=$($clock.Elapsed.TotalSeconds -ge 3)"
Get-Content (Join-Path $StateDir 'infinitary.log') -Raw
""")
        self.assertIn("waited=True", out)
        self.assertIn("A turn is still running", out)

    def test_a_paused_work_task_stays_paused(self):
        out = self.pwsh(self.WORK + """
$script:state = 'Disabled'; $script:alive = $false
$null = Update-Infinitary
$script:calls -join ','
""")
        self.assertEqual(out.strip(), "install alive=False")

    def test_a_work_task_left_off_by_a_run_cut_short_is_started_again(self):
        out = self.pwsh(self.WORK + """
$script:state = 'Disabled'; $script:have = '0.8.19'
Set-Content (Join-Path $StateDir 'work-suspended') 'x'
$null = Update-Infinitary
$script:calls -join ','
""")
        self.assertEqual(out.strip(), "enable,start")


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class TaskTests(unittest.TestCase):
    STEPS = [
        "Wait for the guest to answer over SSH",
        "Set the time zone",
        "Find the deploy user's local app data folder",
        "Create the folder of the Infinitary update script",
        "Install the Infinitary update script",
        "Install the newest stable Infinitary",
        "Report the installed Infinitary",
        "Update Infinitary every night at 11 PM Eastern",
        "Sign the deploy user in at every boot",
        "Set up the crew's commit signing",
        "Report the crew's commit signing",
        "Say that the crew's commit signing was skipped",
    ]

    def listed(self, playbook):
        out = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", "--extra-vars", "windows_timezone=UTC", str(DEPLOYMENT / playbook)],
            check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
        return [line.split("TAGS:")[0].strip() for line in out.splitlines() if "TAGS:" in line and not line.strip().startswith("play #")]

    def tasks(self):
        return plays_of(DEPLOYMENT / "tasks" / "infinitary.yml")

    def test_the_infinitary_playbook_runs_only_these_steps(self):
        self.assertEqual(self.listed("infinitary.yml"), self.STEPS)

    def test_the_full_deploy_runs_them_after_devtools(self):
        names = self.listed("deploy.yml")
        self.assertGreater(names.index(self.STEPS[2]), names.index("Install and configure devtools"))
        self.assertEqual([n for n in names if n in self.STEPS[2:]], self.STEPS[2:])

    def test_the_updater_runs_daily_at_11_pm_by_the_machines_clock_as_the_deploy_user(self):
        (task,) = [t for t in self.tasks() if "community.windows.win_scheduled_task" in t]
        module = task["community.windows.win_scheduled_task"]
        # An offset or a Z would pin the time through daylight saving changes.
        self.assertEqual(module["triggers"], [{"type": "daily", "start_boundary": "2026-01-01T23:00:00"}])
        self.assertEqual(module["username"], "{{ ansible_user }}")
        self.assertEqual(module["logon_type"], "interactive_token")

    # A run ended by its task or the deploy skips the script's finally block, leaving the work off.
    @unittest.skipUnless(PWSH, "pwsh is not installed")
    def test_a_run_is_allowed_longer_than_the_scripts_own_waits(self):
        waits = subprocess.run(
            [PWSH, "-NoProfile", "-NonInteractive", "-Command",
             f". '{SCRIPT}'; $LockLimitSeconds + $TurnLimitSeconds + $StopLimitSeconds + $InstallLimitSeconds"],
            check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
        tasks = {t["name"]: t for t in self.tasks()}
        limit = tasks["Update Infinitary every night at 11 PM Eastern"]["community.windows.win_scheduled_task"]["execution_time_limit"]
        hours = int(limit.removeprefix("PT").removesuffix("H"))
        self.assertGreater(hours * 3600, int(waits))
        self.assertGreater(tasks["Install the newest stable Infinitary"]["async"], int(waits))

    def test_every_task_that_handles_the_password_hides_its_log(self):
        holders = []
        for file in (DEPLOYMENT / "deploy.yml", DEPLOYMENT / "infinitary.yml", DEPLOYMENT / "tasks" / "infinitary.yml"):
            loaded = plays_of(file)
            tasks = [t for p in loaded for t in p.get("tasks", [p])]
            holders += [t for t in tasks if "windows_password" in json.dumps(t)]
        self.assertEqual([t["name"] for t in holders], ["Sign the deploy user in at every boot"])
        self.assertIs(holders[0]["no_log"], True)

    # The key is a secret like the password: restored from 1Password, never in a log. Only a
    # task's `when` may name it; a debug task that printed it would hold it like any other.
    def test_the_crew_key_is_handled_only_by_a_task_that_hides_its_log(self):
        def holds(task):
            return "crew_signing_key" in json.dumps({k: v for k, v in task.items() if k != "when"})
        holders = [t for t in self.tasks() if holds(t)]
        self.assertEqual([t["name"] for t in holders], ["Set up the crew's commit signing"])
        self.assertIs(holders[0]["no_log"], True)

if __name__ == "__main__":
    unittest.main()
