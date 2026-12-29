"""Runs the trim tasks of src/deployment/tasks under pwsh, with stand-ins for fsutil, Get-Volume and
the scheduled task. No host contact.

The user's ask these hold, to stop windows-dev's trims stalling the drive it shares with k8s-main: windows-dev's deploy turns off live
delete notifications for NTFS, and for ReFS when a ReFS or Dev Drive volume exists, turns off the
retrim of the scheduled drive optimization, and the verify target checks both. Skipped without
`ansible-playbook` and `pwsh`.

The stand-in fsutil answers `behavior query DisableDeleteNotify` in the words of Microsoft's page for
`fsutil behavior` ("NTFS DisableDeleteNotify = 1", "ReFS DisableDeleteNotify is not currently set"),
with the description Windows 11 puts after a value.
"""

import itertools
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

import leftovers
from needs_ansible import needs_ansible
from test_deploy import ANSIBLE, PLAYBOOK, PWSH, plays_of, with_files

leftovers.begin()

DEPLOYMENT = PLAYBOOK.parent
STEP = "Turn off live delete notifications and the scheduled retrim"
CHECK = "Check that windows-dev sends no trims of its own"

STAND_INS = r"""
$StateFile = Join-Path $env:STUB_ROOT 'state.json'
function Read-State { Get-Content -Raw $StateFile | ConvertFrom-Json -AsHashtable }
function Write-State($State, $Call) {
  ConvertTo-Json -Depth 5 $State | Set-Content $StateFile
  Add-Content (Join-Path $env:STUB_ROOT 'writes') $Call }
function fsutil.exe {
  $state = Read-State
  $global:LASTEXITCODE = 0
  if ("$args" -eq 'behavior query DisableDeleteNotify') {
    foreach ($name in 'NTFS', 'ReFS') {
      if ($null -eq $state.notify[$name]) { "$name DisableDeleteNotify is not currently set" }
      elseif ($state.notify[$name] -eq 0) { "$name DisableDeleteNotify = 0  (Allows TRIM operations to be sent to the storage device)" }
      else { "$name DisableDeleteNotify = 1  (Prevents TRIM operations from being sent to the storage device)" }
    }
    return
  }
  if ($args.Count -eq 5 -and "$($args[0..2])" -eq 'behavior set DisableDeleteNotify') {
    if (-not $env:STUB_IGNORES_SET) { $state.notify[$args[3]] = [int]$args[4] }
    Write-State $state "fsutil $args"
    return
  }
  "stand-in fsutil: no stand-in for $args"; $global:LASTEXITCODE = 1 }
function Get-Volume { [CmdletBinding()] param()
  foreach ($type in (Read-State).volumes) { [pscustomobject]@{ FileSystemType = $type } } }
function Get-ScheduledTask { [CmdletBinding()] param($TaskPath, $TaskName)
  if ("$TaskPath$TaskName" -ne '\Microsoft\Windows\Defrag\ScheduledDefrag') { throw "no such task $TaskPath$TaskName" }
  [pscustomobject]@{ State = (Read-State).task; Triggers = $null
    Settings = [pscustomobject]@{ MaintenanceSettings = [pscustomobject]@{ Period = 'P7D'; Deadline = 'P1M' } } } }
function Get-CimInstance { [CmdletBinding()] param($ClassName)
  if ($env:STUB_UNREADABLE) { Write-Error 'The WMI query failed.'; return }
  [pscustomobject]@{ LastBootUpTime = [datetime]'2026-12-14T09:30:00' } }
function Get-ScheduledTaskInfo { [CmdletBinding()] param($TaskPath, $TaskName)
  if ($env:STUB_UNREADABLE) { Write-Error 'The task information could not be read.'; return }
  [pscustomobject]@{ LastRunTime = '12/20/2026 2:00:00 AM'; NextRunTime = $null } }
function Disable-ScheduledTask { [CmdletBinding()] param($TaskPath, $TaskName)
  $state = Read-State
  $state.task = 'Disabled'
  Write-State $state "disable $TaskPath$TaskName" }
"""


def script_of(task_file, name):
    (task,) = [t for t in plays_of(DEPLOYMENT / "tasks" / task_file) if t["name"] == name]
    return with_files(task["ansible.windows.win_powershell"]["script"])


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class TrimTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.step = script_of("trim.yml", STEP)
        cls.check = script_of("trim-verify.yml", CHECK)

    def run_tasks(self, scripts, ntfs=0, refs=None, volumes=("NTFS",), task="Ready", **env):
        """Runs each script in turn on one stand-in guest. Returns what each answered, the writes
        Windows saw and the guest afterwards."""
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "state.json").write_text(json.dumps(
                {"notify": {"NTFS": ntfs, "ReFS": refs}, "volumes": list(volumes), "task": task}))
            answers = []
            for script in scripts:
                harness = root / "trim-test.ps1"
                harness.write_text(f"""{STAND_INS}
$Ansible = [pscustomobject]@{{ Changed = $null; Result = $null }}
try {{
{script}
  ConvertTo-Json @{{ changed = $Ansible.Changed; lines = @($Ansible.Result) }}
}} catch {{
  ConvertTo-Json @{{ error = "$_" }}
}}
""")
                done = subprocess.run(
                    [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                    text=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=120,
                    env={**os.environ, "STUB_ROOT": tmp, **env})
                self.assertEqual(done.returncode, 0, done.stderr)
                answers.append(json.loads(done.stdout))
            writes = (root / "writes").read_text().splitlines() if (root / "writes").exists() else []
            return answers, writes, json.loads((root / "state.json").read_text())

    def test_ntfs_only_guest_is_turned_off_once(self):
        (first, again), writes, guest = self.run_tasks([self.step, self.step])
        self.assertTrue(first["changed"])
        self.assertFalse(again["changed"])
        self.assertEqual(writes, [
            "fsutil behavior set DisableDeleteNotify NTFS 1",
            r"disable \Microsoft\Windows\Defrag\ScheduledDefrag",
        ])
        self.assertEqual(guest["notify"], {"NTFS": 1, "ReFS": None})
        # What was there before, which the undo needs, and the schedule as it was read.
        self.assertIn("NTFS DisableDeleteNotify was 0.", first["lines"])
        self.assertIn("ScheduledDefrag was Ready.", first["lines"])
        self.assertIn("maintenance period P7D, deadline P1M", " ".join(first["lines"]))

    def test_a_deploy_reads_the_boot_time_before_and_after(self):
        # A guest five hours behind UTC, so a local time shown as UTC is caught.
        answers, _, _ = self.run_tasks([self.step, self.check], TZ="America/New_York")
        for answer in answers:
            self.assertIn("Windows last booted 2026-12-14 14:30:00Z.", answer["lines"])

    def test_a_report_that_cannot_be_read_does_not_keep_trim_on(self):
        (first, checked), _, guest = self.run_tasks([self.step, self.check], STUB_UNREADABLE="1")
        self.assertEqual((guest["notify"]["NTFS"], guest["task"]), (1, "Disabled"))
        self.assertNotIn("error", checked)
        self.assertIn("The schedule of ScheduledDefrag could not be read", " ".join(first["lines"]))
        self.assertIn("ScheduledDefrag was Ready.", first["lines"])

    def test_a_refs_volume_adds_the_refs_setting(self):
        for refs in (None, 0):
            with self.subTest(refs=refs):
                (first,), writes, guest = self.run_tasks([self.step], refs=refs, volumes=("NTFS", "ReFS"))
                self.assertIn("fsutil behavior set DisableDeleteNotify ReFS 1", writes)
                self.assertEqual(guest["notify"], {"NTFS": 1, "ReFS": 1})

    def test_check_passes_only_when_nothing_can_trim_and_writes_nothing(self):
        for ntfs, refs, has_refs, task in itertools.product((0, 1), (None, 0, 1), (False, True), ("Ready", "Running", "Disabled")):
            with self.subTest(ntfs=ntfs, refs=refs, has_refs=has_refs, task=task):
                (answer,), writes, _ = self.run_tasks(
                    [self.check], ntfs=ntfs, refs=refs, task=task,
                    volumes=("NTFS", "ReFS") if has_refs else ("NTFS",))
                off = ntfs == 1 and task == "Disabled" and (refs == 1 or not has_refs)
                self.assertEqual("error" not in answer, off, answer)
                self.assertEqual(writes, [])
                if not off:
                    for named, wrong in (("NTFS still", ntfs != 1), ("ReFS still", has_refs and refs != 1), ("ScheduledDefrag", task != "Disabled")):
                        self.assertEqual(named in answer["error"], wrong, answer["error"])

    def test_the_check_fails_when_windows_did_not_take_the_setting(self):
        (_, checked), _, _ = self.run_tasks([self.step, self.check], STUB_IGNORES_SET="1")
        self.assertIn("NTFS still sends delete notifications", checked["error"])

    def test_deploy_and_deploy_trim_run_the_step_then_the_check_and_verify_only_checks(self):
        def listed(playbook):
            done = subprocess.run(
                [ANSIBLE, "--list-tasks", "-i", "localhost,", "-e", "windows_timezone=UTC", str(DEPLOYMENT / playbook)],
                check=True, text=True, capture_output=True, stdin=subprocess.DEVNULL)
            return [line.split("TAGS:")[0].strip() for line in done.stdout.splitlines()
                    if "TAGS:" in line and not line.strip().startswith("play #")]

        narrow = listed("trim.yml")
        self.assertEqual(narrow, [STEP, "Report what trim was before", CHECK, "Report that trim is off"])
        full = listed("deploy.yml")
        start = full.index(STEP)
        self.assertEqual(full[start:start + len(narrow)], narrow)
        self.assertEqual(listed("verify.yml"), [CHECK, "Report that trim is off"])


if __name__ == "__main__":
    unittest.main()
