"""The CLI install request: scope the deploy, keep reruns unchanged and report PASS or FAIL."""

import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile

import leftovers
from needs_ansible import needs_ansible
from test_deploy import ANSIBLE, plays_of

leftovers.begin()

DEPLOYMENT = pathlib.Path(__file__).resolve().parent.parent / "src" / "deployment"
PWSH = shutil.which("pwsh")


@unittest.skipUnless(PWSH, "pwsh is not installed")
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
            exe = root / "vendor-op.exe"
            exe.write_text('#!/bin/sh\n[ "$1" = --version ] && echo 2.44.0\n')
            exe.chmod(0o755)
            archive = root / "op_windows_amd64_v2.44.0.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.write(exe, "op.exe")
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            harness = root / "op-test.ps1"
            harness.write_text(f"""
$ErrorActionPreference = 'Stop'
$env:TEMP = $env:ProgramFiles = $PSScriptRoot
$script:versionCommand = '{exe}'
$fixtureZip = '{archive}'
$fixtureSha = '{digest}'
. '{DEPLOYMENT / 'files' / 'winget.ps1'}'
. '{DEPLOYMENT / 'files' / 'op.ps1'}'
{setup}
{script}
""")
            return subprocess.run(
                [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                text=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=30,
            )

    @needs_ansible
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

    @needs_ansible
    def test_install_and_rerun_through_winget_and_the_fallback(self):
        tasks = plays_of(DEPLOYMENT / "tasks" / "op.yml")
        install, verify = [
            re.sub(r"(?m)^.*lookup\('ansible.builtin.file'.*\n", "", task["ansible.windows.win_powershell"]["script"])
            for task in tasks if "ansible.windows.win_powershell" in task
        ]
        (path_task,) = [task for task in tasks if "ansible.windows.win_path" in task]
        path_args = path_task["ansible.windows.win_path"]
        # Apply the actual task's arguments to a disposable PATH instead of the Windows registry.
        render = subprocess.run(
            [shutil.which("ansible"), "localhost", "-c", "local", "-i", "localhost,",
             "-m", "ansible.builtin.debug", "-a", json.dumps({"msg":
                 "{% if " + path_task["when"] + " %}" + path_args["elements"] + "{% endif %}"}),
             "-e", json.dumps({"op_install": {"result": {"directory": "1Password CLI"}}})],
            text=True, capture_output=True, stdin=subprocess.DEVNULL, check=True,
        )
        path_entry = json.loads(render.stdout.split("=>", 1)[1]).get("msg", "")
        self.assertEqual(path_args["scope"], "machine")
        done = self.pwsh(f"""
$install = {{ {install} }}
$verify = {{ {verify} }}
foreach ($mode in 'existing', 'winget', 'fallback', 'no-winget') {{
  $script:mode = $mode
  $script:availableDir = Join-Path $PSScriptRoot $mode
  $null = New-Item -ItemType Directory $script:availableDir
  $env:ProgramFiles = $script:availableDir
  $script:machinePath = $script:availableDir
  if ($mode -eq 'existing') {{ Copy-Item $script:versionCommand (Join-Path $script:availableDir 'op.exe') }}
  $script:packages = @()
  $script:staged = 0
  for ($i = 0; $i -lt 2; $i++) {{
    $Ansible = @{{ Changed = $true; Result = @{{}} }}
    & $install -ArchiveUrl $fixtureZip -ArchiveSha256 $fixtureSha
    if ($Ansible.Result.directory -and '{path_entry}') {{
      $script:machinePath = Join-Path $script:availableDir '{path_entry}'
      # Linux and macOS need an execute bit that a Windows PE file does not need.
      $binary = Join-Path $script:machinePath 'op.exe'
      if (Test-Path -LiteralPath $binary) {{ /bin/chmod +x $binary }}
    }}
    $changed = $Ansible.Changed
    $Ansible = @{{ Changed = $true; Result = @{{}} }}
    & $verify
    ConvertTo-Json -Compress @{{ mode = $mode; changed = $changed; version = $Ansible.Result.version;
      packages = $script:packages; staged = $script:staged }}
  }}
}}
$script:machinePath = $PSScriptRoot
$Ansible = @{{ Changed = $true; Result = @{{}} }}
& $verify
ConvertTo-Json -Compress $Ansible.Result
""", setup=r"""
function Get-OpPath { $script:machinePath }
function Get-Command {
  param($Name, $CommandType, $ErrorAction)
  # PowerShell on Unix does not find an .exe on PATH by name. Use its actual PATH and ask for the full file.
  $env:Path.Split([IO.Path]::PathSeparator) | ForEach-Object {
    Microsoft.PowerShell.Core\Get-Command -Name (Join-Path $_ $Name) -CommandType $CommandType -ErrorAction $ErrorAction
  }
}
function Find-Winget {
  if ($script:mode -eq 'no-winget') { throw 'winget.exe was not found: App Installer is missing.' }
  'winget.exe'
}
function Invoke-Winget {
  param($Winget, $Arguments)
  if ($Arguments[0] -ne 'install') { throw "Unexpected WinGet action: $Arguments" }
  $script:packages += $Arguments[2]
  if ($script:mode -eq 'fallback') {
    return [pscustomobject]@{ ExitCode = -1978335157; Output = 'The source could not be opened.' }
  }
  Copy-Item $script:versionCommand (Join-Path $script:availableDir 'op.exe')
  [pscustomobject]@{ ExitCode = 0; Output = 'Successfully installed.' }
}
function Invoke-WebRequest {
  param($Uri, $OutFile, [switch]$UseBasicParsing)
  Copy-Item -LiteralPath $Uri -Destination $OutFile
  $script:staged++
}
""")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        rows = [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]
        expected = []
        for mode, packages, staged in (
            ("existing", [], 0), ("winget", ["AgileBits.1Password.CLI"], 0),
            ("fallback", ["AgileBits.1Password.CLI"], 1), ("no-winget", [], 1),
        ):
            for changed in (mode != "existing", False):
                expected.append(dict(mode=mode, changed=changed, version="2.44.0", packages=packages, staged=staged))
        self.assertEqual(rows, [*expected, {}])

        for version, expect_ok in ((rows[0]["version"], True), ("", False), (" ", False)):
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
try { Install-OpFromArchive -Directory $destination -Url $fixtureZip -Sha256 $fixtureSha } catch { $_.Exception.Message }
Test-Path -LiteralPath $destination
@(Get-ChildItem -Path $env:TEMP -Filter 'windows-dev-op-*').Count
""")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(done.stdout.splitlines(), [
            "The 1Password CLI archive did not match its pinned SHA-256.", "False", "0",
        ])
