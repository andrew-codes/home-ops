"""Checks of the sudo step of src/deployment/deploy.yml and the sudo part of its final check: the real
task scripts, with files/sudo.ps1 put in as Ansible's lookup puts it, under pwsh, with stand-ins for
the registry and sudo.exe. No host contact.

The user's ask these hold: windows-dev's deploy turns on Enable sudo in Settings, System, For
developers, a rerun is safe and changes nothing, and the deploy's check fails unless sudo is on.
Needs `ansible-playbook` and `pwsh` (skipped without `pwsh`).

The stand-in registry is a JSON file holding each value with its type, or "denied" for a key
deploy may not read. A value of type "unsupported" reads as $null, as the registry provider reads a
type it does not support. Its Get-ItemProperty fails as the registry provider does: a missing key is
an ItemNotFoundException, a missing value asked for by -Name a PSArgumentException, and a key it
may not read a SecurityException. The stand-in sudo.exe does
what `sudo config --enable <mode>` does in microsoft/sudo (sudo/src/main.rs, try_enable_sudo): it
refuses without an administrator or when the policy does not allow the mode, and otherwise writes
the mode to the setting and says which mode sudo is in, in sudo's own words.
"""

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
from test_deploy import ANSIBLE, PLAYBOOK, PWSH, final_check_stand_ins, plays_of, with_files
from test_tailscale import MODULE

leftovers.begin()

STEP = "Turn sudo on in the developer settings"
CHECK = "Check the NVIDIA driver, the RTX 5080, RDP, UAC and sudo"
SETTING = "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Sudo"
POLICY = "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\Sudo"
UAC = "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System"

STAND_INS = r"""
$env:SystemRoot = $env:STUB_ROOT
$RegistryFile = Join-Path $env:STUB_ROOT 'registry.json'
function Read-Registry {
  if (Test-Path $RegistryFile) { Get-Content -Raw $RegistryFile | ConvertFrom-Json -AsHashtable } else { @{} } }
# Windows PowerShell reads a DWORD as a signed Int32 and a REG_SZ as a string.
function Get-ItemProperty { [CmdletBinding()] param($Path, $Name)
  function Fail($e, $id, $category) {
    $PSCmdlet.WriteError([System.Management.Automation.ErrorRecord]::new($e, $id, $category, $Path)) }
  $values = (Read-Registry)[$Path]
  if ($null -eq $values) {
    return Fail ([System.Management.Automation.ItemNotFoundException]::new("Cannot find path '$Path' because it does not exist.")) 'PathNotFound' 'ObjectNotFound' }
  if ($values -eq 'denied') {
    return Fail ([System.Security.SecurityException]::new('Requested registry access is not allowed.')) 'System.Security.SecurityException' 'PermissionDenied' }
  if ($Name -and -not $values.ContainsKey($Name)) {
    return Fail ([System.Management.Automation.PSArgumentException]::new("Property $Name does not exist at path $Path.")) 'System.Management.Automation.PSArgumentException' 'InvalidArgument' }
  $item = [ordered]@{ PSPath = $Path }
  foreach ($n in $values.Keys) {
    if ($Name -and $n -ne $Name) { continue }
    $v = $values[$n]
    $item[$n] = if ($v.type -eq 'dword') { [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$v.value), 0) }
      elseif ($v.type -eq 'unsupported') { $null } else { [string]$v.value }
  }
  [pscustomobject]$item }
Set-Item -LiteralPath "function:global:$(Join-Path $env:SystemRoot 'System32/sudo.exe')" -Value {
  Add-Content (Join-Path $env:STUB_ROOT 'sudo-calls') ($args -join ' ')
  $modes = @{ disable = 0; forceNewWindow = 1; disableInput = 2; normal = 3 }
  $words = 'Disabled', 'Force New Window', 'Disable Input', 'Inline'
  if ($args.Count -ne 3 -or $args[0] -ne 'config' -or $args[1] -ne '--enable' -or -not $modes.ContainsKey($args[2])) {
    "stand-in sudo.exe: no stand-in for $args"; $global:LASTEXITCODE = 2; return }
  if ($env:STUB_NOT_ADMIN) { 'You must run this command as an administrator.'; $global:LASTEXITCODE = -1; return }
  $registry = Read-Registry
  if ($registry[$env:STUB_POLICY] -eq 'denied') { 'stand-in sudo.exe: the policy cannot be read'; $global:LASTEXITCODE = 1; return }
  $policy = if ($registry[$env:STUB_POLICY]) { $registry[$env:STUB_POLICY]['Enabled'] }
  if ($policy -and $policy.type -ne 'dword') { 'stand-in sudo.exe: the policy is not a DWORD'; $global:LASTEXITCODE = 1; return }
  $cap = if ($policy) { [Math]::Min([uint32]$policy.value, 3) } else { 3 }
  $mode = $modes[$args[2]]
  if ($mode -gt $cap) {
    if ($cap -eq 0) { "Sudo is disabled by your organization's policy." } else { "stand-in sudo.exe: the policy allows up to mode $cap" }
    $global:LASTEXITCODE = -1; return }
  if (-not $registry[$env:STUB_SETTING]) { $registry[$env:STUB_SETTING] = @{} }
  $registry[$env:STUB_SETTING]['Enabled'] = @{ type = 'dword'; value = $mode }
  ConvertTo-Json -Depth 5 $registry | Set-Content $RegistryFile
  if ($mode -eq 0) { 'Sudo is disabled on this machine.' } else { "Sudo is currently in $($words[$mode]) mode on this machine" }
  $global:LASTEXITCODE = 0 }
"""


DENIED = ("denied", None)
UNSUPPORTED = ("unsupported", None)


def registry(installed, setting, policy):
    """The stand-in guest: sudo.exe there or not, and the two values, each None (missing), DENIED
    (a key deploy may not read) or a (type, value) pair. UAC is off, as deploy leaves it."""
    keys = {UAC: {"EnableLUA": {"type": "dword", "value": 0}}}
    for key, value in ((SETTING, setting), (POLICY, policy)):
        if value == DENIED:
            keys[key] = "denied"
        elif value is not None:
            keys[key] = {"Enabled": {"type": value[0], "value": value[1]}}
    return {"installed": installed, "keys": keys}


def expected(installed, setting, policy):
    """What the rule says for a starting state, from sudo's documented reading of the two values:
    the words of the reason deploy stops for, or None and the setting after the step."""
    if DENIED in (setting, policy):
        return "so it cannot tell whether sudo is on", None
    if not installed:
        return "has no sudo", None
    if policy is not None and policy[0] != "dword":
        return "is not a DWORD, so sudo refuses to run", None
    if policy == ("dword", 0):
        return "A policy turns sudo off", None
    on = setting is not None and setting[0] == "dword" and setting[1] != 0
    return None, setting if on else ("dword", 1)


W, D, I = "In a new window", "With input disabled", "Inline"
# The mode sudo runs in, by the setting's DWORD when it is on (rows) and the policy (columns:
# missing, 1, 2, 3), from microsoft/sudo's reading: unsigned, above 3 counts as 3, capped at the
# policy.
SHOWN = {
    1: (W, W, W, W),
    2: (D, W, D, D),
    3: (I, W, D, I),
    4: (I, W, D, I),
    0xFFFFFFFF: (I, W, D, I),
}
POLICY_COLUMN = {None: 0, ("dword", 1): 1, ("dword", 2): 2, ("dword", 3): 3}


def shown(setting, policy):
    return SHOWN[setting[1]][POLICY_COLUMN[policy]]


def stand_in_root(case):
    tmp = tempfile.TemporaryDirectory()
    case.addCleanup(tmp.cleanup)
    root = pathlib.Path(tmp.name)
    (root / "System32").mkdir()
    (root / "stand-ins.ps1").write_text(
        STAND_INS + final_check_stand_ins(root / "nvidia-smi.exe"))
    env = dict(os.environ, STUB_ROOT=str(root), STAND_INS=str(root / "stand-ins.ps1"),
               STUB_SETTING=SETTING, STUB_POLICY=POLICY)
    return root, env


def set_guest(root, guest):
    sudo = root / "System32" / "sudo.exe"
    if guest["installed"]:
        sudo.write_text("")
    elif sudo.exists():
        sudo.unlink()
    (root / "registry.json").write_text(json.dumps(guest["keys"]))
    (root / "sudo-calls").unlink(missing_ok=True)


def task_script(name):
    (play,) = plays_of(PLAYBOOK)
    (task,) = [t for t in play["tasks"] if t.get("name") == name]
    return with_files(task["ansible.windows.win_powershell"]["script"])


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class SudoScriptTests(unittest.TestCase):
    """The step's and the check's scripts as win_powershell runs them, each in a fresh $Ansible."""

    def setUp(self):
        self.root, self.env = stand_in_root(self)
        (self.root / "step.ps1").write_text(task_script(STEP))
        (self.root / "check.ps1").write_text(task_script(CHECK))

    def run_cases(self, guests, script, **env):
        """Runs `script`, a list of 'step' and 'check' runs, on each guest in turn, in one pwsh."""
        (self.root / "cases.json").write_text(json.dumps(guests))
        names = ",".join(script)
        harness = self.root / "harness.ps1"
        harness.write_text(textwrap.dedent(f"""\
            . $env:STAND_INS
            $tasks = @{{
              step = [scriptblock]::Create((Get-Content -Raw '{self.root / "step.ps1"}'))
              check = [scriptblock]::Create((Get-Content -Raw '{self.root / "check.ps1"}'))
            }}
            function Invoke-Task($Name) {{
              $Ansible = [pscustomobject]@{{ Changed = $true; Result = @{{}} }}
              try {{ $null = & $tasks[$Name]; $thrown = $null }} catch {{ $thrown = $_.Exception.Message }}
              [ordered]@{{ task = $Name; changed = $Ansible.Changed; result = @($Ansible.Result); thrown = $thrown }}
            }}
            $cases = Get-Content -Raw '{self.root / "cases.json"}' | ConvertFrom-Json -AsHashtable
            $out = foreach ($guest in $cases) {{
              $exe = Join-Path $env:SystemRoot 'System32/sudo.exe'
              if ($guest.installed) {{ Set-Content $exe '' }} else {{ Remove-Item $exe -ErrorAction SilentlyContinue }}
              ConvertTo-Json -Depth 5 $guest.keys | Set-Content $RegistryFile
              Remove-Item (Join-Path $env:STUB_ROOT 'sudo-calls') -ErrorAction SilentlyContinue
              $runs = @(foreach ($name in '{names}'.Split(',')) {{ Invoke-Task $name }})
              $calls = @(Get-Content (Join-Path $env:STUB_ROOT 'sudo-calls') -ErrorAction SilentlyContinue)
              [ordered]@{{ runs = $runs; setting = (Read-Registry)['{SETTING}']; calls = $calls }}
            }}
            ConvertTo-Json -Depth 8 -InputObject @($out)
            """))
        done = subprocess.run(
            [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
            capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=280, env=dict(self.env, **env))
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        return json.loads(done.stdout)

    # Every starting state: sudo.exe there or not, the setting missing, each mode, a value above 3,
    # the largest DWORD, a string, a type PowerShell reads as $null or unreadable, and the policy
    # missing, each mode, a string, a type read as $null or unreadable. The rule: deploy leaves sudo
    # on, keeping a mode already on, or stops saying why; a rerun changes nothing; and, with
    # everything else it checks passing, the final check passes exactly when sudo is on.
    def test_every_starting_state_ends_with_sudo_on_or_a_reason_and_a_rerun_changes_nothing(self):
        settings = [None, ("dword", 0), ("dword", 1), ("dword", 2), ("dword", 3), ("dword", 4),
                    ("dword", 0xFFFFFFFF), ("sz", "1"), UNSUPPORTED, DENIED]
        policies = [None, ("dword", 0), ("dword", 1), ("dword", 2), ("dword", 3), ("sz", "1"),
                    UNSUPPORTED, DENIED]
        states = [(i, s, p) for i in (True, False) for s in settings for p in policies]
        guests = [registry(*state) for state in states]
        results = self.run_cases(guests, ["check", "step", "step", "check"])
        self.assertEqual(len(results), len(states))
        for (installed, setting, policy), guest, got in zip(states, guests, results):
            with self.subTest(installed=installed, setting=setting, policy=policy):
                check_before, first, second, check_after = got["runs"]
                stop, after = expected(installed, setting, policy)
                if stop:
                    for run in got["runs"]:
                        self.assertIn(stop, run["thrown"] or "")
                    self.assertEqual(got["setting"], guest["keys"].get(SETTING))
                    self.assertEqual(got["calls"], [])
                    continue
                was_on = after == setting
                self.assertIsNone(first["thrown"])
                self.assertEqual(first["changed"], not was_on)
                self.assertEqual(got["setting"]["Enabled"], {"type": after[0], "value": after[1]})
                self.assertEqual(got["calls"], [] if was_on else ["config --enable forceNewWindow"])
                self.assertIsNone(second["thrown"])
                self.assertFalse(second["changed"])
                self.assertIn(f"sudo is on ({shown(after, policy)})", check_after["result"])
                if was_on:
                    self.assertIsNone(check_before["thrown"])
                    self.assertIn(f"sudo is on ({shown(setting, policy)})", check_before["result"])
                else:
                    self.assertIn("sudo is off on windows-dev", check_before["thrown"] or "")

    def test_the_step_fails_with_sudos_own_words_when_deploy_is_not_an_administrator(self):
        (got,) = self.run_cases([registry(True, None, None)], ["step"], STUB_NOT_ADMIN="1")
        (step,) = got["runs"]
        self.assertIn("sudo config --enable forceNewWindow failed (exit code -1)", step["thrown"] or "")
        self.assertIn("You must run this command as an administrator.", step["thrown"])


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class SudoDeployTests(unittest.TestCase):
    """The step and the final check through Ansible, as deploy runs them, on a guest with sudo off."""

    def setUp(self):
        self.root, env = stand_in_root(self)
        modules = self.root / "collections" / "ansible_collections" / "ansible" / "windows" / "plugins" / "modules"
        modules.mkdir(parents=True)
        (modules / "win_powershell.py").write_text(MODULE)
        (play,) = plays_of(PLAYBOOK)
        tasks = [t for t in play["tasks"] if t.get("name") in (STEP, CHECK)]
        self.assertEqual([t["name"] for t in tasks], [STEP, CHECK])
        (self.root / "files").symlink_to(PLAYBOOK.parent / "files")
        (self.root / "play.yml").write_text(json.dumps(
            [{"hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": tasks}]))
        self.env = dict(
            env,
            ANSIBLE_COLLECTIONS_PATH=f"{self.root / 'collections'}",
            ANSIBLE_PYTHON_INTERPRETER=sys.executable,
            ANSIBLE_LOCAL_TEMP=str(self.root / "ansible-tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
        )

    def deploy(self):
        result = subprocess.run(
            [ANSIBLE, "-v", "--inventory", "localhost,", str(self.root / "play.yml")],
            capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=240, env=self.env)
        result.output = result.stdout + result.stderr
        return result

    def test_deploy_turns_sudo_on_and_checks_it_and_a_second_deploy_changes_nothing(self):
        set_guest(self.root, registry(True, ("dword", 0), None))
        first = self.deploy()
        self.assertEqual(first.returncode, 0, first.output)
        self.assertIn("changed=1", first.stdout)
        self.assertIn("Turned sudo on (In a new window). sudo says: Sudo is currently in Force New Window mode on this machine", first.stdout)
        self.assertIn("sudo is on (In a new window)", first.stdout)
        again = self.deploy()
        self.assertEqual(again.returncode, 0, again.output)
        self.assertIn("changed=0", again.stdout)
        self.assertIn("sudo is on (In a new window), left as it is.", again.stdout)
        self.assertEqual((self.root / "sudo-calls").read_text().splitlines(), ["config --enable forceNewWindow"])


if __name__ == "__main__":
    unittest.main()
