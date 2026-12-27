"""The CLI install request: scope the deploy, keep reruns unchanged and report PASS or FAIL."""

import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

import leftovers
from test_deploy import ANSIBLE, plays_of

leftovers.begin()

DEPLOYMENT = pathlib.Path(__file__).resolve().parent.parent / "src" / "deployment"
PWSH = shutil.which("pwsh")


@unittest.skipUnless(ANSIBLE and PWSH, "Ansible and PowerShell are required")
class OpDeployTests(unittest.TestCase):
    def listed_tasks(self, playbook):
        done = subprocess.run(
            [ANSIBLE, "--list-tasks", "-i", "localhost,", "-e", "windows_timezone=UTC", str(DEPLOYMENT / playbook)],
            check=True, text=True, capture_output=True, stdin=subprocess.DEVNULL,
        )
        return [line.split("TAGS:")[0].strip() for line in done.stdout.splitlines()
                if "TAGS:" in line and not line.strip().startswith("play #")]

    def pwsh(self, script, setup=""):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            # A Windows command from PowerShell's point of view: a version only on --version.
            exe = root / "op.exe"
            exe.write_text('#!/bin/sh\n[ "$1" = --version ] && echo 2.44.0\n')
            exe.chmod(0o755)
            harness = root / "op-test.ps1"
            harness.write_text(f"""
$ErrorActionPreference = 'Stop'
$env:TEMP = $env:ProgramFiles = $PSScriptRoot
$script:versionCommand = '{exe}'
. '{DEPLOYMENT / 'files' / 'winget.ps1'}'
. '{DEPLOYMENT / 'files' / 'op.ps1'}'
{setup}
{script}
""")
            return subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                text=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=30,
            )

    def test_normal_and_narrow_deploy_include_the_cli_steps(self):
        scoped = self.listed_tasks("op.yml")
        self.assertEqual(scoped, [
            "Make sure the 1Password CLI is installed",
            "Put the fallback 1Password CLI on the machine PATH",
            "Ask the 1Password CLI for its version",
            "Report the 1Password CLI version",
        ])
        full = self.listed_tasks("deploy.yml")
        start = full.index(scoped[0])
        self.assertEqual(full[start:start + len(scoped)], scoped)

    def test_install_and_rerun_through_winget_and_the_fallback(self):
        tasks = plays_of(DEPLOYMENT / "tasks" / "op.yml")
        install, verify = [
            re.sub(r"(?m)^.*lookup\('ansible.builtin.file'.*\n", "", task["ansible.windows.win_powershell"]["script"])
            for task in tasks if "ansible.windows.win_powershell" in task
        ]
        done = self.pwsh(f"""
$install = {{ {install} }}
$verify = {{ {verify} }}
foreach ($mode in 'existing', 'winget', 'fallback', 'no-winget') {{
  $script:mode = $mode
  $script:available = $mode -eq 'existing'
  $script:packages = @()
  $script:staged = 0
  for ($i = 0; $i -lt 2; $i++) {{
    $Ansible = @{{ Changed = $true; Result = @{{}} }}
    & $install
    if ($Ansible.Result.directory) {{ $script:available = $true }}
    $changed = $Ansible.Changed
    $Ansible = @{{ Changed = $true; Result = @{{}} }}
    & $verify
    ConvertTo-Json -Compress @{{ mode = $mode; changed = $changed; version = $Ansible.Result.version;
      packages = $script:packages; staged = $script:staged }}
  }}
}}
$script:available = $false
$Ansible = @{{ Changed = $true; Result = @{{}} }}
& $verify
ConvertTo-Json -Compress $Ansible.Result
""", setup="""
function Get-Command {
  [CmdletBinding()]
  param($Name, $CommandType)
  if ($Name -eq 'op.exe' -and $script:available) { [pscustomobject]@{ Source = $script:versionCommand } }
  if ($Name -eq 'winget.exe' -and $script:mode -ne 'no-winget') { [pscustomobject]@{ Source = 'winget.exe' } }
}
function Get-ChildItem { [CmdletBinding()] param($Path, $Filter, [switch]$Recurse) }
function Start-Sleep { param($Seconds) }
function Invoke-Winget {
  param($Winget, $Arguments)
  if ($Arguments[0] -eq 'install') {
    $script:packages += $Arguments[2]
    $script:available = $true
  }
  $exitCode = if ($script:mode -eq 'fallback') { -1978335157 } else { 0 }
  [pscustomobject]@{ ExitCode = $exitCode; Output = 'The source could not be opened.' }
}
function Install-OpFromArchive { param($Directory) $script:staged++ }
""")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        rows = [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]
        expected = []
        for mode, packages, staged in (
            ("existing", [], 0), ("winget", ["AgileBits.1Password.CLI"], 0),
            ("fallback", [], 1), ("no-winget", [], 1),
        ):
            for changed in (mode != "existing", False):
                expected.append(dict(mode=mode, changed=changed, version="2.44.0", packages=packages, staged=staged))
        self.assertEqual(rows, [*expected, {}])

        for version, expect_ok in ((rows[0]["version"], True), ("", False)):
            with self.subTest(version=version):
                result = {"version": version} if version else rows[-1]
                check = subprocess.run(
                    [shutil.which("ansible"), "localhost", "-c", "local", "-i", "localhost,",
                     "-m", "ansible.builtin.assert", "-a", json.dumps(tasks[-1]["ansible.builtin.assert"]),
                     "-e", json.dumps({"op_version": {"result": result}})],
                    capture_output=True, text=True, stdin=subprocess.DEVNULL,
                    env={**os.environ, "ANSIBLE_NOCOLOR": "1"},
                )
                self.assertEqual(check.returncode == 0, expect_ok, check.stdout + check.stderr)
                self.assertIn("PASS - 1Password CLI (op) 2.44.0" if expect_ok else "FAIL - 1Password CLI (op)", check.stdout)

    def test_fallback_refuses_an_unchecked_archive(self):
        done = self.pwsh("""
function Invoke-WebRequest {
  param($Uri, $OutFile, [switch]$UseBasicParsing)
  Set-Content -LiteralPath $OutFile -Value '<html>Package not found</html>'
}
$destination = Join-Path $env:ProgramFiles '1Password CLI'
try { Install-OpFromArchive -Directory $destination } catch { $_.Exception.Message }
Test-Path -LiteralPath $destination
@(Get-ChildItem -Path $env:TEMP -Filter 'windows-dev-op-*').Count
""")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(done.stdout.splitlines(), [
            "The 1Password CLI archive did not match its pinned SHA-256.", "False", "0",
        ])
