"""Runs the C++ tools tasks of src/deployment/deploy.yml with ansible on localhost and their
PowerShell under pwsh, with stand-ins for Windows and the Visual Studio installer. No host contact.

The stand-in guest is a folder: vswhere.exe answers with the properties of the real one that the
script reads, cl.exe holds only its version, and the stand-in installer records its arguments and
leaves the guest as the test says.

The user's ask these hold: the deployment installs Visual Studio 2022 Build Tools 17.14 with MSVC
14.44.35211 or later, the Windows 11 SDK 10.0.26100 and the .NET Framework 4.8 SDK, a second
deployment changes nothing, and a failed or restart-pending install is said plainly. Needs
`ansible-playbook` and `pwsh` (skipped without `pwsh`).
"""

import itertools
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

import leftovers
from needs_ansible import needs_ansible
from test_deploy import ANSIBLE, PLAYBOOK, PWSH, plays_of
from test_tailscale import MODULE

leftovers.begin()

SCRIPT = PLAYBOOK.parent / "files" / "cpp-tools.ps1"
INSTALL = "Install the C++ tools for Unreal Engine"
REBOOT = "Reboot once when UAC or Hyper-V changed or Windows asks for it"
CHECK = "Check the C++ tools for Unreal Engine"

# The subject of the certificate on Microsoft's published vs_BuildTools.exe.
SIGNER = "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US"

# A guest: the Build Tools instance, the version in its cl.exe, how much of the Windows SDK is
# there, and whether the .NET Framework SDK is. READY has every tool.
READY = {"instance": "complete", "compiler": "14.44.35230.0", "sdk": "all", "netfx": True}
EMPTY = {"instance": "none", "compiler": None, "sdk": "none", "netfx": False}
# The first release of 17.14 without the two SDKs.
OLDER = {"instance": "first", "compiler": "14.44.35207.1", "sdk": "none", "netfx": False}

STAND_INS = r"""
$Root = $env:STUB_ROOT
${env:ProgramFiles(x86)} = $Root
$Tools = Join-Path $Root 'BuildTools'
$Compiler = Join-Path $Tools 'VC/Tools/MSVC/14.44.35207/bin/Hostx64/x64/cl.exe'
$SdkHeaders = 'Include/10.0.26100.0/um/windows.h', 'Include/10.0.26100.0/ucrt/corecrt.h'
$SdkRest = 'Lib/10.0.26100.0/um/x64/kernel32.lib', 'Lib/10.0.26100.0/ucrt/x64/ucrt.lib', 'bin/10.0.26100.0/x64/rc.exe'
$NetfxFiles = 'Include/um/mscoree.h', 'Lib/um/x64/mscoree.lib'
$Instances = @{
  complete = '17.14.38010.16', $true, $false
  restart = '17.14.38010.16', $false, $true
  unfinished = '17.14.38010.16', $false, $false
  first = '17.14.36109.1', $true, $false
  firstUnfinished = '17.14.36109.1', $false, $false
  old = '17.12.35707.178', $true, $false
}
function Set-Files($Folder, $Names, $There) {
  foreach ($name in $Names) {
    $path = Join-Path $Folder $name
    if ($There) { $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path)); [IO.File]::WriteAllText($path, '') }
    elseif ([IO.File]::Exists($path)) { [IO.File]::Delete($path) }
  }
}
# A function named like the program's path runs in its place, without a process for every case.
Set-Item -LiteralPath "function:global:$Root/Microsoft Visual Studio/Installer/vswhere.exe" -Value {
  $instances = [IO.File]::ReadAllText((Join-Path $env:STUB_ROOT 'instance.json'))
  # Without -all, vswhere leaves out an instance that is not complete.
  if ($args -contains '-all' -or $instances -match '"isComplete": true') { $instances } else { '[]' }
}
function Set-Guest($Guest) {
  [IO.File]::WriteAllText("$Root/guest.json", (ConvertTo-Json $Guest))
  Set-Files $Root 'Microsoft Visual Studio/Installer/vswhere.exe' ($Guest.instance -ne 'none')
  if ($Guest.instance -ne 'none') {
    $version, $complete, $restart = $Instances[$Guest.instance]
    [IO.File]::WriteAllText((Join-Path $Root 'instance.json'), (ConvertTo-Json -InputObject @(
      [ordered]@{ instanceId = '5f9a1c3e'; installationPath = $Tools; installationVersion = $version; isComplete = $complete; isRebootRequired = $restart })))
  }
  Set-Files $Tools 'VC/Tools/MSVC/14.44.35207/bin/Hostx64/x64/cl.exe' ([bool]$Guest.compiler)
  if ($Guest.compiler) { [IO.File]::WriteAllText($Compiler, $Guest.compiler) }
  Set-Files (Join-Path $Root 'Kits/10') $SdkHeaders ($Guest.sdk -ne 'none')
  Set-Files (Join-Path $Root 'Kits/10') $SdkRest ($Guest.sdk -eq 'all')
  Set-Files (Join-Path $Root 'Kits/NETFXSDK/4.8') $NetfxFiles ([bool]$Guest.netfx)
}
function Get-Item { param($Path, $ErrorAction)
  if ([IO.File]::Exists($Compiler) -and $Compiler -like $Path) {
    [pscustomobject]@{ VersionInfo = [pscustomobject]@{ ProductVersion = [IO.File]::ReadAllText($Compiler) } } } }
function Get-ItemProperty { param($Path, $ErrorAction)
  switch ($Path) {
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots' { [pscustomobject]@{ KitsRoot10 = "$Root/Kits/10/" } }
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Microsoft SDKs\NETFXSDK\4.8' { [pscustomobject]@{ KitsInstallationFolder = "$Root/Kits/NETFXSDK/4.8/" } }
  } }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing)
  [IO.File]::AppendAllText("$Root/downloads", "$Uri`n")
  [IO.File]::WriteAllText($OutFile, 'exe') }
function Get-AuthenticodeSignature { param($FilePath)
  [pscustomobject]@{ Status = $env:STUB_SIGNATURE; SignerCertificate = [pscustomobject]@{ Subject = $env:STUB_SIGNER } } }
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  [IO.File]::AppendAllText("$Root/installs", "$([IO.Path]::GetFileName($FilePath)) $ArgumentList`n")
  $outcome = if ($script:Outcome) { $script:Outcome } else { $env:STUB_OUTCOME | ConvertFrom-Json }
  # Microsoft's installer, as seen on Windows 11: only update brings an instance to its own version,
  # finished or not, and adds no tool to it. It refuses to install over an older one.
  if ($outcome.exit -eq 0) {
    $guest = [IO.File]::ReadAllText("$Root/guest.json") | ConvertFrom-Json
    if ($ArgumentList -like "update --installPath ""$Tools"" *") {
      $guest.instance = 'complete'
      if ($guest.compiler -like '14.44.*') { $guest.compiler = '14.44.35230.0' }
      Set-Guest $guest
      return [pscustomobject]@{ ExitCode = 0 }
    }
    if ($guest.instance -in 'first', 'firstUnfinished', 'old') { return [pscustomobject]@{ ExitCode = 1 } }
  }
  Set-Guest $outcome.guest
  if ($outcome.errors) { [IO.File]::WriteAllText((Join-Path ([IO.Path]::GetTempPath()) 'dd_setup_20261216_errors.log'), $outcome.errors) }
  [pscustomobject]@{ ExitCode = [int]$outcome.exit } }
"""

# Restarting finishes an install that waits for it.
REBOOT_MODULE = """#!/usr/bin/python
import os
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(reboot_timeout=dict(type="int")))
root = os.environ["STUB_ROOT"]
with open(os.path.join(root, "reboots"), "a") as f:
    f.write("reboot\\n")
path = os.path.join(root, "instance.json")
if os.path.exists(path):
    with open(path) as f:
        text = f.read()
    if '"isRebootRequired": true' in text:
        with open(path, "w") as f:
            f.write(text.replace('"isComplete": false', '"isComplete": true').replace('"isRebootRequired": true', '"isRebootRequired": false'))
module.exit_json(changed=True)
"""


def stub_root(case):
    tmp = tempfile.TemporaryDirectory()
    case.addCleanup(tmp.cleanup)
    root = pathlib.Path(tmp.name)
    (root / "temp").mkdir()
    (root / "stand-ins.ps1").write_text(STAND_INS)
    env = dict(
        os.environ,
        TMPDIR=str(root / "temp"),
        STUB_ROOT=str(root),
        STAND_INS=str(root / "stand-ins.ps1"),
        STUB_SIGNATURE="Valid",
        STUB_SIGNER=SIGNER,
    )
    return root, env


def run_pwsh(root, env, script):
    harness = root / "harness.ps1"
    harness.write_text(textwrap.dedent(script))
    return subprocess.run(
        [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
        capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=280, env=env)


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class CppToolsStepTests(unittest.TestCase):
    def setUp(self):
        self.root, env = stub_root(self)
        modules = self.root / "collections" / "ansible_collections" / "ansible" / "windows" / "plugins" / "modules"
        modules.mkdir(parents=True)
        (modules / "win_powershell.py").write_text(MODULE)
        (modules / "win_reboot.py").write_text(REBOOT_MODULE)
        # The real tasks and the real reboot between them, beside the files they look up.
        (play,) = plays_of(PLAYBOOK)
        tasks = [t for t in play["tasks"] if t.get("name") in (INSTALL, REBOOT, CHECK)]
        self.assertEqual([t["name"] for t in tasks], [INSTALL, REBOOT, CHECK])
        tasks[0]["poll"] = 1
        (self.root / "files").symlink_to(PLAYBOOK.parent / "files")
        (self.root / "play.yml").write_text(json.dumps(
            [{"hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": tasks}]))
        unchanged = {name: {"changed": False} for name in ("uac_setting", "hyperv_feature", "wsl_install")}
        self.variables = json.dumps({**unchanged, "reboot_pending": {"result": False}})
        self.env = dict(
            env,
            ANSIBLE_COLLECTIONS_PATH=f"{self.root / 'collections'}",
            ANSIBLE_PYTHON_INTERPRETER=sys.executable,
            ANSIBLE_LOCAL_TEMP=str(self.root / "ansible-tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
            ANSIBLE_ASYNC_DIR=str(self.root / "ansible-async"),
        )

    def guest(self, guest):
        done = run_pwsh(self.root, self.env, f". $env:STAND_INS\nSet-Guest ('{json.dumps(guest)}' | ConvertFrom-Json)\n")
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)

    def deploy(self, exit=0, leaves=READY, errors=None, **env):
        outcome = json.dumps({"exit": exit, "guest": leaves, "errors": errors})
        result = subprocess.run(
            [ANSIBLE, "-v", "--inventory", "localhost,", "--extra-vars", self.variables, str(self.root / "play.yml")],
            capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=240,
            env=dict(self.env, STUB_OUTCOME=outcome, **env))
        result.output = result.stdout + result.stderr
        return result

    def lines(self, name):
        path = self.root / name
        return path.read_text().splitlines() if path.exists() else []

    def test_a_fresh_guest_gets_every_tool_and_a_second_deploy_changes_nothing(self):
        self.guest(EMPTY)
        result = self.deploy()
        self.assertEqual(result.returncode, 0, result.output)
        self.assertIn("changed=1", result.stdout)
        self.assertIn("with MSVC 14.44.35230.0, the Windows 11 SDK 10.0.26100 and the .NET Framework 4.8 SDK", result.stdout)
        installs = [
            "vs_BuildTools.exe"
            " --add Microsoft.VisualStudio.Component.VC.14.44.17.14.x86.x64"
            " --add Microsoft.VisualStudio.Component.Windows11SDK.26100"
            " --add Microsoft.Net.Component.4.8.SDK"
            " --quiet --wait --norestart"]
        self.assertEqual(self.lines("installs"), installs)
        again = self.deploy()
        self.assertEqual(again.returncode, 0, again.output)
        self.assertIn("changed=0", again.stdout)
        self.assertEqual(self.lines("downloads"), ["https://aka.ms/vs/17/release/vs_BuildTools.exe"])
        self.assertEqual(self.lines("installs"), installs)
        self.assertEqual(self.lines("reboots"), [])

    def test_an_install_that_waits_for_a_restart_is_finished_by_the_plays_one_reboot(self):
        result = self.deploy(exit=3010, leaves={**READY, "instance": "restart"})
        self.assertEqual(result.returncode, 0, result.output)
        self.assertIn("Visual Studio waits for a restart to finish the install.", result.stdout)
        self.assertEqual(self.lines("reboots"), ["reboot"])

    def test_a_restart_left_over_from_an_earlier_deploy_needs_no_second_install(self):
        self.guest({**READY, "instance": "restart"})
        result = self.deploy()
        self.assertEqual(result.returncode, 0, result.output)
        self.assertEqual(self.lines("installs"), [])
        self.assertEqual(self.lines("reboots"), ["reboot"])

    def test_tools_still_missing_after_the_restart_fail_the_deploy(self):
        result = self.deploy(exit=3010, leaves={**READY, "netfx": False})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.lines("reboots"), ["reboot"])
        self.assertIn("Unreal Engine cannot build C++ projects on windows-dev, missing: the .NET Framework 4.8 SDK.", result.output)

    def test_a_failed_install_stops_with_its_code_what_it_means_and_the_installers_errors(self):
        result = self.deploy(exit=5003, leaves=EMPTY, errors="Error 0x80072ee7: Failed to download the installer.")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("failed (exit code 5003: it could not download the Visual Studio Installer)", result.output)
        self.assertIn("Error 0x80072ee7: Failed to download the installer.", result.output)
        self.assertEqual(self.lines("reboots"), [])

    def test_an_installer_not_validly_signed_by_microsoft_is_never_run(self):
        for env in ({"STUB_SIGNATURE": "HashMismatch"}, {"STUB_SIGNER": "CN=Someone, O=Someone Else"}):
            with self.subTest(env=env):
                result = self.deploy(**env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("not validly signed by Microsoft", result.output)
                self.assertEqual(self.lines("installs"), [])


# No Build Tools at all, or one of six kinds of instance with one of these compilers; none, part
# or all of the Windows SDK; with and without the .NET Framework SDK.
INSTANCES = ("complete", "restart", "unfinished", "first", "firstUnfinished", "old")
# Unreal Engine 5.9 refuses 14.44.0 to 14.44.35210 and 14.51; 14.44.35207 shipped in 17.14.0.
COMPILERS = {None: False, "14.44.35207.1": False, "14.44.35210.0": False, "14.44.35211.0": True, "14.44.35230.0": True, "14.51.36014.0": False}
GUESTS = [
    {"instance": instance, "compiler": compiler, "sdk": sdk, "netfx": netfx}
    for instance, compiler in [("none", None), *itertools.product(INSTANCES, COMPILERS)]
    for sdk in ("none", "headers", "all") for netfx in (False, True)
]
# The installer's documented exit codes: success, success that waits for a restart, and failures.
DONE = (0, 1641, 3010)
FAILED = (1, 740, 1001, 1003, 1602, 1603, 1618, 5003, 5004, 5005, 5007, 8001, 8006, 8010, -1073720687, -1073741510)


def has_every_tool(guest):
    return guest["instance"] in ("complete", "restart", "first") and COMPILERS[guest["compiler"]] and guest["sdk"] == "all" and guest["netfx"]


@unittest.skipUnless(PWSH, "pwsh is not installed")
class CppToolsRuleTests(unittest.TestCase):
    """Two rules, over the 222 guests in GUESTS: one Build Tools instance or none, one compiler folder,
    and a .NET Framework SDK that is whole or absent.

    The user's ask: the installer starts exactly when a tool is missing or has the wrong version, and
    then brings every tool, checked with each guest before the deployment. The deployment only says
    the tools are installed when every one is there, checked with each guest after each success code,
    and after each failure code with all tools and with none, from a guest without Build Tools and
    from one with older ones. Install-CppTools and Confirm-CppTools run as written.
    """

    def run_cases(self, cases):
        root, env = stub_root(self)
        (root / "cases.json").write_text(json.dumps(cases))
        done = run_pwsh(root, env, f"""\
            $ErrorActionPreference = 'Stop'
            . $env:STAND_INS
            . '{SCRIPT}'
            $results = foreach ($case in (Get-Content -Raw "$Root/cases.json" | ConvertFrom-Json)) {{
              Set-Guest $case.before
              $script:Outcome = $case
              [IO.File]::Delete("$Root/installs")
              $done = $null
              $said = try {{ $done = Install-CppTools; $done.Message }} catch {{ $_.Exception.Message }}
              $confirmed = try {{ $null = Confirm-CppTools; $true }} catch {{ $false }}
              @{{ said = "$said"; failed = -not $done; changed = $done.Changed; restart = $done.Restart; runs = @([IO.File]::Exists("$Root/installs") ? [IO.File]::ReadAllLines("$Root/installs") : @()).Count; confirmed = $confirmed }}
            }}
            ConvertTo-Json @($results)
            """)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        results = json.loads(done.stdout)
        self.assertEqual(len(results), len(cases))
        return zip(cases, results)

    def test_the_installer_runs_exactly_when_a_tool_is_missing_or_wrong_and_brings_it(self):
        self.assertEqual(len(GUESTS), 222)
        for case, result in self.run_cases([{"before": guest, "exit": 0, "guest": READY} for guest in GUESTS]):
            with self.subTest(**case["before"]):
                self.assertFalse(result["failed"], result["said"])
                ran = result["runs"] > 0
                self.assertEqual(ran, not has_every_tool(case["before"]))
                self.assertEqual(result["changed"], ran)
                # Tools that only wait for the restart are not called installed before it.
                self.assertEqual(result["confirmed"], ran or case["before"]["instance"] != "restart")

    def test_the_tools_are_only_called_installed_when_every_one_is_there(self):
        ends = [(code, guest) for code in DONE for guest in GUESTS] + [(code, guest) for code in FAILED for guest in (READY, EMPTY)]
        cases = [{"before": before, "exit": code, "guest": guest} for before in (EMPTY, OLDER) for code, guest in ends]
        self.assertEqual(len(cases), 1396)
        for case, result in self.run_cases(cases):
            code, guest = case["exit"], case["guest"]
            with self.subTest(before=case["before"]["instance"], exit=code, **guest):
                waits = code != 0 or guest["instance"] == "restart"
                if code != 0:
                    # The message names this code, so nothing may run after it.
                    self.assertEqual(result["runs"], 1)
                if code in FAILED:
                    self.assertTrue(result["failed"])
                    self.assertIn(f"exit code {code}", result["said"])
                elif waits:
                    self.assertFalse(result["failed"])
                    self.assertTrue(result["restart"])
                    self.assertIn("waits for a restart", result["said"])
                else:
                    self.assertEqual(result["failed"], not has_every_tool(guest))
                self.assertEqual(result["confirmed"], has_every_tool(guest) and guest["instance"] != "restart")


if __name__ == "__main__":
    unittest.main()
