"""Runs src/deployment/tasks/tailscale.yml with ansible on localhost and its PowerShell under
pwsh, with stand-ins for Windows and Tailscale. No host contact.

A stand-in `ansible.windows.win_powershell` hands the task's script and parameters to pwsh, so
the tasks run as written: the lookup of files/tailscale.ps1, `no_log` and the report task
included. The download, the signature check and msiexec are PowerShell functions; msiexec "installs"
a stand-in tailscale.exe that answers `status --json` from a list and records every other call.

The captain's ask these hold: windows-dev's deploy connects it to the tailnet as windows-dev,
unattended, a rerun on a joined guest is safe, and the auth key is never on a command line or in
the output. Nothing cleans up after a killed deploy, so no file on the computer that runs it may
hold the key at any moment either. Needs `ansible-playbook` and `pwsh` (skipped without `pwsh`).
"""

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

import leftovers
from needs_ansible import needs_ansible
from test_background_steps import sent_manifest
from test_deploy import ANSIBLE, PWSH
from test_infinitary import plays_of

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOYMENT = APP / "src" / "deployment"
SECRET = "tskey-auth-kSECRETvalue123-notForLogs"

# $Ansible and the parameters as win_powershell gives them to a script.
MODULE = """#!/usr/bin/python
import json, os, subprocess, tempfile
from ansible.module_utils.basic import AnsibleModule

module = AnsibleModule(argument_spec=dict(
    script=dict(type="str", required=True), parameters=dict(type="dict")))
with tempfile.TemporaryDirectory() as tmp:
    paths = {n: os.path.join(tmp, n) for n in ("script.ps1", "parameters.json", "harness.ps1", "out.json")}
    with open(paths["script.ps1"], "w") as f:
        f.write(module.params["script"])
    with open(paths["parameters.json"], "w") as f:
        json.dump(module.params["parameters"] or {}, f)
    with open(paths["harness.ps1"], "w") as f:
        f.write('''$Ansible = [pscustomobject]@{ Changed = $true; Result = $null }
. $env:STAND_INS
$parameters = Get-Content -Raw '%(parameters.json)s' | ConvertFrom-Json -AsHashtable
$null = & ([scriptblock]::Create((Get-Content -Raw '%(script.ps1)s'))) @parameters
@{ changed = $Ansible.Changed; result = $Ansible.Result } | ConvertTo-Json -Depth 5 | Set-Content '%(out.json)s'
''' % paths)
    done = subprocess.run(["pwsh", "-NoProfile", "-NonInteractive", "-File", paths["harness.ps1"]],
                          capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if done.returncode != 0:
        module.fail_json(msg=done.stdout + done.stderr)
    with open(paths["out.json"]) as f:
        module.exit_json(**json.load(f))
"""

STUB = f"""#!{sys.executable}
import json, os, sys
root = os.environ["STUB_ROOT"]
argv = sys.argv[1:]
if argv[:1] == ["version"]:
    print(os.environ.get("STUB_INSTALLED_VERSION", "1.106.6"))
    sys.exit(0)
if argv[:1] == ["status"]:
    if os.environ.get("STUB_STATUS_ERROR"):
        sys.stderr.write(os.environ["STUB_STATUS_ERROR"] + "\\n")
        sys.exit(1)
    with open(os.path.join(root, "statuses.json")) as f:
        statuses = json.load(f)
    if len(statuses) > 1:
        with open(os.path.join(root, "statuses.json"), "w") as f:
            json.dump(statuses[1:], f)
    sys.stderr.write("Warning: a note tailscale prints on stderr\\n")
    print(json.dumps(statuses[0]))
    sys.exit(0)
record = {{"argv": argv}}
for arg in argv:
    if arg.startswith("--auth-key=file:"):
        path = arg.split("file:", 1)[1]
        record["key_path"] = path
        with open(path, "rb") as f:
            record["key_content"] = f.read().decode("utf-8")
with open(os.path.join(root, "calls.jsonl"), "a") as out:
    out.write(json.dumps(record) + "\\n")
if argv[0] == "up" and os.environ.get("STUB_UP_RC"):
    key = record.get("key_content", "")
    print(f"backend error: invalid key {{key}}")
    sys.exit(int(os.environ["STUB_UP_RC"]))
"""

STAND_INS = """
$env:ProgramFiles = $env:STUB_ROOT
function Get-NetFirewallRule { param($Name, $ErrorAction)
  if (Test-Path (Join-Path $env:STUB_ROOT "rule-$Name")) { $Name } }
function Save-Rule($verb, $rule) {
  Set-Content (Join-Path $env:STUB_ROOT "rule-$($rule.Name)") ($rule | ConvertTo-Json -Compress)
  Add-Content (Join-Path $env:STUB_ROOT 'firewall') "$verb $($rule.Name)"
  Add-Content (Join-Path $env:STUB_ROOT 'calls.jsonl') (@{ argv = @('firewall', $verb, $rule.Name) } | ConvertTo-Json -Compress) }
function New-NetFirewallRule { param($Name, $DisplayName, $Direction, $Action, $Enabled, $Profile, $Protocol, $LocalPort, $RemoteAddress)
  Save-Rule 'new' $PSBoundParameters }
function Set-NetFirewallRule { param($Name, $Direction, $Action, $Enabled, $Profile, $Protocol, $LocalPort, $RemoteAddress)
  Save-Rule 'set' $PSBoundParameters }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing)
  Add-Content (Join-Path $env:STUB_ROOT 'downloads') $Uri
  Set-Content -Path $OutFile -Value 'msi' }
function Get-AuthenticodeSignature { param($FilePath)
  [pscustomobject]@{ Status = $env:STUB_SIGNATURE; SignerCertificate = [pscustomobject]@{ Subject = $env:STUB_SIGNER } } }
function New-Object { param($ComObject)
  if ($ComObject -ne 'WindowsInstaller.Installer') { throw "Unexpected COM object $ComObject" }
  $record = [pscustomobject]@{}
  $record | Add-Member ScriptMethod StringData { param($index) $env:STUB_MSI_VERSION }
  $view = [pscustomobject]@{ Record = $record }
  # The real View methods return output too; a caller that does not discard it gets an array, as on a real MSI.
  $view | Add-Member ScriptMethod Execute { 'execute-output' }
  $view | Add-Member ScriptMethod Fetch { $this.Record }
  $view | Add-Member ScriptMethod Close { 'close-output' }
  $database = [pscustomobject]@{ View = $view }
  $database | Add-Member ScriptMethod OpenView { param($query) $this.View }
  $installer = [pscustomobject]@{ Database = $database }
  $installer | Add-Member ScriptMethod OpenDatabase { param($file, $mode) $this.Database }
  return $installer
}
function Start-Process { param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  Add-Content (Join-Path $env:STUB_ROOT 'installs') "$FilePath $($ArgumentList -join ' ')"
  if ($env:STUB_MSIEXEC_RC -eq '0') {
    $dir = New-Item -ItemType Directory -Force -Path (Join-Path $env:STUB_ROOT 'Tailscale')
    Copy-Item (Join-Path $env:STUB_ROOT 'stub') (Join-Path $dir 'tailscale.exe')
    chmod 755 (Join-Path $dir 'tailscale.exe')
  }
  [pscustomobject]@{ ExitCode = [int]$env:STUB_MSIEXEC_RC } }
"""

# The subject of the certificate on the published tailscale-setup MSI (1.106.6).
SIGNER = "CN=Tailscale Inc., O=Tailscale Inc., L=Toronto, S=Ontario, C=CA, SERIALNUMBER=1131559-5"


# Stands for ssh: keeps what Ansible sends to Windows, its own arguments and the files that hold the
# key meanwhile, as text or the way it is sent, then reports a lost connection, which ends the run.
SSH = f"""#!{sys.executable}
import json, os, pathlib, sys
sent = sys.stdin.buffer.read()
forms = [os.environ["TAILSCALE_AUTH_KEY"].encode(), *[part for part in sent.split(bytes(4))[1:] if part]]
files = [str(p) for p in pathlib.Path(os.environ["MACHINE"]).rglob("*")
         if p.is_file() and any(form in p.read_bytes() for form in forms)]
with open(os.environ["RECORD"], "a") as out:
    out.write(json.dumps({{"argv": sys.argv, "sent": sent.decode(), "files": files}}) + "\\n")
sys.exit(255)
"""


def node(state, name="windows-dev", expiry=None, has_key=False, node_id="node-id-1"):
    self_node = {"DNSName": f"{name}.example.ts.net.", "ID": node_id}
    if expiry:
        self_node["KeyExpiry"] = expiry
    return {"BackendState": state, "HaveNodeKey": has_key, "Self": self_node}


@unittest.skipUnless(PWSH, "pwsh is not installed")
class TailscaleStep(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        modules = self.root / "collections" / "ansible_collections" / "ansible" / "windows" / "plugins" / "modules"
        modules.mkdir(parents=True)
        (modules / "win_powershell.py").write_text(MODULE)
        (self.root / "stub").write_text(STUB)
        (self.root / "stand-ins.ps1").write_text(STAND_INS)
        (self.root / "temp").mkdir()
        # The real tasks, beside the real files directory they look the script up in.
        (self.root / "play.yml").write_text(textwrap.dedent(f"""\
            - hosts: localhost
              connection: local
              gather_facts: false
              tasks:
                - ansible.builtin.import_tasks: {DEPLOYMENT / "tasks" / "tailscale.yml"}
            """))
        self.env = dict(
            {k: v for k, v in os.environ.items() if k != "TAILSCALE_AUTH_KEY"},
            ANSIBLE_COLLECTIONS_PATH=f"{self.root / 'collections'}",
            ANSIBLE_PYTHON_INTERPRETER=sys.executable,
            ANSIBLE_LOCAL_TEMP=str(self.root / "ansible-tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
            TMPDIR=str(self.root / "temp"),
            STUB_ROOT=str(self.root),
            STAND_INS=str(self.root / "stand-ins.ps1"),
            STUB_SIGNATURE="Valid",
            STUB_SIGNER=SIGNER,
            STUB_MSIEXEC_RC="0",
            STUB_MSI_VERSION="1.106.6",
        )

    def install(self):
        (self.root / "Tailscale").mkdir()
        shutil.copy(self.root / "stub", self.root / "Tailscale" / "tailscale.exe")
        (self.root / "Tailscale" / "tailscale.exe").chmod(0o755)

    def run_play(self, statuses, key=SECRET, **env):
        (self.root / "statuses.json").write_text(json.dumps(statuses))
        # How scripts/deploy.ts hands over the key.
        if key is not None:
            env["TAILSCALE_AUTH_KEY"] = key
        result = subprocess.run(
            [ANSIBLE, "-v", "--inventory", "localhost,", str(self.root / "play.yml")],
            capture_output=True, text=True, env=dict(self.env, **env), stdin=subprocess.DEVNULL, timeout=240)
        result.output = result.stdout + result.stderr
        return result

    def lines(self, name):
        path = self.root / name
        return path.read_text().splitlines() if path.exists() else []

    def recorded(self):
        return [json.loads(line) for line in self.lines("calls.jsonl")]

    def calls(self):
        """The calls of tailscale.exe, without the firewall ones recorded beside them."""
        return [c for c in self.recorded() if c["argv"][0] != "firewall"]

    def rules(self):
        return [json.loads(path.read_text()) for path in sorted(self.root.glob("rule-*"))]

    def assert_passed(self, result):
        self.assertEqual(result.returncode, 0, result.output)


@unittest.skipIf(os.name == "nt", "Windows cannot start the stand-in tailscale.exe, a script with a #! line")
class TailscaleStatusTests(TailscaleStep):
    def test_a_failing_status_says_what_tailscale_said(self):
        self.install()
        # Without ansible, so that the minute the step gives the daemon to settle can be cut.
        harness = self.root / "status.ps1"
        harness.write_text(textwrap.dedent(f"""\
            $ErrorActionPreference = 'Stop'
            . $env:STAND_INS
            . '{DEPLOYMENT / "files" / "tailscale.ps1"}'
            $TailscaleSettleSeconds = 0
            try {{ Get-TailscaleStatus }} catch {{ $_.Exception.Message }}
            """))
        done = subprocess.run(
            [PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
            capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=120,
            env=dict(self.env, STUB_STATUS_ERROR="the Tailscale service is not running"))
        self.assertEqual(
            done.stdout.strip(), "tailscale status failed (exit code 1): the Tailscale service is not running", done.stderr)


@needs_ansible
class TailscaleStepTests(TailscaleStep):
    def test_a_fresh_guest_installs_the_signed_msi_and_joins_unattended_as_windows_dev(self):
        result = self.run_play([node("NeedsLogin"), node("Running")])
        self.assert_passed(result)
        self.assertEqual(self.lines("downloads"), ["https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi"])
        (install,) = self.lines("installs")
        self.assertIn("/qn /norestart TS_NOLAUNCH=1", install)
        (call,) = self.calls()
        self.assertEqual(
            [a for a in call["argv"] if not a.startswith("--auth-key=")],
            ["up", "--timeout=60s", "--unattended", "--accept-routes=false", "--hostname=windows-dev"])
        self.assertIn("Connected to the tailnet as windows-dev, unattended, accepting only Remote Desktop and SSH from it.", result.stdout)
        self.assertIn("changed=1", result.stdout)

    def test_only_remote_desktop_and_ssh_are_left_open_to_the_tailnet(self):
        # The captain's choice: "Only Remote Desktop and SSH". Every port of both protocols.
        self.assert_passed(self.run_play([node("NeedsLogin"), node("Running")]))
        rules = self.rules()
        for rule in rules:
            self.assertEqual(
                (rule["Direction"], rule["Action"], rule["Enabled"], rule["Profile"]), ("Inbound", "Block", "True", "Any"))
            self.assertEqual(rule["RemoteAddress"], ["100.64.0.0/10", "fd7a:115c:a1e0::/48"])
        blocked = {"TCP": set(), "UDP": set()}
        for rule in rules:
            for span in rule["LocalPort"]:
                first, last = (int(n) for n in span.split("-"))
                blocked[rule["Protocol"]].update(range(first, last + 1))
        every = set(range(1, 65536))
        self.assertEqual(every - blocked["TCP"], {22, 3389})
        self.assertEqual(every - blocked["UDP"], {3389})

    def test_the_limit_is_in_place_before_the_join_and_a_rerun_adds_no_second_rule(self):
        self.assert_passed(self.run_play([node("NeedsLogin"), node("Running")]))
        self.assertEqual([c["argv"][0] for c in self.recorded()], ["firewall", "firewall", "up"])
        result = self.run_play([node("Running")], key=None)
        self.assert_passed(result)
        self.assertEqual(
            self.lines("firewall"),
            ["new windows-dev-tailnet-tcp", "new windows-dev-tailnet-udp",
             "set windows-dev-tailnet-tcp", "set windows-dev-tailnet-udp"])
        self.assertIn("changed=0", result.stdout)

    def test_the_key_reaches_tailscale_only_through_a_file_that_is_removed(self):
        result = self.run_play([node("NeedsLogin"), node("Running")])
        self.assert_passed(result)
        (call,) = self.calls()
        self.assertEqual(call["key_content"], SECRET)
        self.assertNotIn(SECRET, " ".join(call["argv"]))
        self.assertFalse(pathlib.Path(call["key_path"]).exists())
        self.assertNotIn(SECRET, result.output)

    def test_a_failed_join_says_why_without_the_key_and_removes_the_file(self):
        result = self.run_play([node("NeedsLogin")], STUB_UP_RC="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("tailscale up failed (exit code 1): backend error: invalid key ***", result.output)
        self.assertNotIn(SECRET, result.output)
        (call,) = self.calls()
        self.assertFalse(pathlib.Path(call["key_path"]).exists())

    def test_a_joined_guest_needs_no_key_and_is_not_joined_again(self):
        self.install()
        for protocol in ("tcp", "udp"):
            (self.root / f"rule-windows-dev-tailnet-{protocol}").write_text("{}")
        result = self.run_play([node("Running")], key=None)
        self.assert_passed(result)
        self.assertEqual(self.lines("downloads"), ["https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi"])
        self.assertEqual(self.lines("installs"), [])
        self.assertEqual(
            [c["argv"] for c in self.calls()],
            [["set", "--unattended", "--accept-routes=false", "--hostname=windows-dev"]])
        self.assertIn("changed=0", result.stdout)

    def test_upgrade_preserves_a_joined_node_without_using_the_auth_key(self):
        self.install()
        result = self.run_play([node("Running"), node("Running"), node("Running")], STUB_INSTALLED_VERSION="1.104.6")
        self.assert_passed(result)
        self.assertEqual(len(self.lines("installs")), 1)
        self.assertEqual([c["argv"][0] for c in self.calls()], ["set"])
        self.assertIn("changed=1", result.stdout)

    def test_upgrade_does_not_rejoin_a_lost_or_replaced_node(self):
        for after in (node("NeedsLogin"), node("Running", node_id="another-node")):
            with self.subTest(after=after):
                self.install()
                # Cleaned up even when an assertion fails, so the next subtest finds no Tailscale folder left over.
                try:
                    result = self.run_play([node("Running"), after], STUB_INSTALLED_VERSION="1.104.6")
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("lost or replaced its signed-in node identity", result.output)
                    self.assertEqual(self.calls(), [])
                finally:
                    shutil.rmtree(self.root / "Tailscale")

    def test_a_stopped_guest_is_brought_up_without_a_key(self):
        self.install()
        result = self.run_play([node("Stopped"), node("Running")], key=None)
        self.assert_passed(result)
        self.assertEqual(
            [c["argv"] for c in self.calls()],
            [["set", "--unattended", "--accept-routes=false", "--hostname=windows-dev"],
             ["up", "--timeout=60s", "--unattended", "--accept-routes=false", "--hostname=windows-dev"]])

    def test_a_starting_daemon_is_waited_for_before_deciding(self):
        self.install()
        result = self.run_play([node("NoState"), node("Starting"), node("Running")], key=None)
        self.assert_passed(result)
        self.assertEqual([c["argv"][0] for c in self.calls()], ["set"])

    def test_a_join_that_waits_for_approval_says_so(self):
        self.install()
        result = self.run_play([node("NeedsLogin"), node("NeedsMachineAuth")], STUB_UP_RC="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("waits for your approval", result.output)
        self.assertNotIn(SECRET, result.output)

    def test_a_guest_off_the_tailnet_without_a_usable_key_stops_naming_the_field(self):
        self.install()
        for key in (None, "", "   ", f"{SECRET} --ssh", f"{SECRET}\n--ssh"):
            with self.subTest(key=key):
                result = self.run_play([node("NeedsLogin")], key=key)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("the 1Password field tailscale/auth-key is empty", result.output)
                self.assertNotIn(SECRET, result.output)
                self.assertEqual(self.calls(), [])

    def test_an_installer_not_validly_signed_by_tailscale_is_never_run(self):
        for env in ({"STUB_SIGNATURE": "HashMismatch"}, {"STUB_SIGNER": "CN=Someone, O=Someone Else"}):
            with self.subTest(env=env):
                result = self.run_play([node("NeedsLogin")], **env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("not validly signed by Tailscale", result.output)
                self.assertEqual(self.lines("installs"), [])

    def test_a_failed_install_stops_with_msiexecs_exit_code(self):
        result = self.run_play([node("NeedsLogin")], STUB_MSIEXEC_RC="1603")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("msiexec exit code 1603", result.output)

    def test_firewall_is_limited_even_when_installer_requires_restart(self):
        result = self.run_play([node("NeedsLogin")], STUB_MSIEXEC_RC="3010")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requires a restart", result.output)
        self.assertEqual(len(self.rules()), 2)
        self.assertEqual(self.calls(), [])

    def test_a_name_already_taken_on_the_tailnet_fails_the_deploy(self):
        self.install()
        result = self.run_play([node("Running", name="windows-dev-1")], key=None)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("name 'windows-dev-1'", result.output)

    def test_a_node_key_that_expires_is_said_with_its_date(self):
        self.install()
        result = self.run_play([node("Running", expiry="2027-06-14T12:00:00Z")], key=None)
        self.assert_passed(result)
        self.assertIn("Its node key expires 2027-06-14", result.stdout)


# Every state tailscaled can report (ipn.State in tailscale's source), each with and without
# a node key. Tailscale calls a node signed out in NeedsLogin, and in NoState while it has no
# node key; NeedsMachineAuth, Stopped and Starting all come after signing in.
STATES = ["NoState", "InUseOtherUser", "NeedsLogin", "NeedsMachineAuth", "Stopped", "Starting", "Running"]


def signed_out(case):
    return case["state"] == "NeedsLogin" or (case["state"] == "NoState" and not case["node_key"])


@unittest.skipUnless(PWSH, "pwsh is not installed")
class TailscaleRuleTests(unittest.TestCase):
    """Three rules, each over every state x node key or none x auth key or none x `up` succeeding or not.

    The captain's ask: a rerun is safe on a joined guest, and the key is never on a command line
    or in the output. Connect-Tailnet runs as written with tailscale.exe calls recorded.
    """

    @classmethod
    def setUpClass(cls):
        cls.cases = [
            {"state": state, "node_key": node_key, "key": key, "up": up}
            for state in STATES for node_key in (False, True) for key in ("", SECRET) for up in (0, 1)
        ]
        script = DEPLOYMENT / "files" / "tailscale.ps1"
        with tempfile.TemporaryDirectory() as tmp:
            harness = pathlib.Path(tmp) / "harness.ps1"
            harness.write_text(textwrap.dedent(f"""\
                $ErrorActionPreference = 'Stop'
                . '{script}'
                $TailscaleSettleSeconds = 0
                function Install-Tailscale {{ $false }}
                function Limit-TailnetInbound {{ $false }}
                function Invoke-Tailscale {{ param([string[]]$Arguments)
                  if ($Arguments[0] -eq 'status') {{
                    $status = @{{ BackendState = $script:state; HaveNodeKey = $script:nodeKey; Self = @{{ DNSName = 'windows-dev.example.ts.net.' }} }}
                    return [pscustomobject]@{{ ExitCode = 0; StdOut = ($status | ConvertTo-Json) }}
                  }}
                  $script:calls += , @($Arguments)
                  $code = 0
                  if ($Arguments[0] -eq 'up') {{
                    $file = $Arguments | Where-Object {{ $_ -like '--auth-key=file:*' }}
                    if ($file) {{ $script:keyFile = $file.Split('file:', 2)[1] }}
                    $code = $script:up
                    if ($code -eq 0) {{ $script:state = 'Running' }}
                  }}
                  [pscustomobject]@{{ ExitCode = $code; Output = "answer $(if ($script:keyFile) {{ Get-Content -Raw $script:keyFile }})" }}
                }}
                $results = foreach ($case in ('{json.dumps(cls.cases)}' | ConvertFrom-Json)) {{
                  $script:state = $case.state; $script:nodeKey = $case.node_key; $script:up = $case.up; $script:calls = @(); $script:keyFile = $null
                  $said = try {{ (Connect-Tailnet -AuthKey $case.key -Hostname 'windows-dev').Message }} catch {{ $_.Exception.Message }}
                  @{{ said = "$said"; calls = @($script:calls); left = [bool]($script:keyFile -and (Test-Path $script:keyFile)) }}
                }}
                ConvertTo-Json @($results) -Depth 6
                """))
            done = subprocess.run([PWSH, "-NoProfile", "-NonInteractive", "-File", str(harness)],
                                  capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=240)
        assert done.returncode == 0, done.stdout + done.stderr
        cls.results = json.loads(done.stdout)

    def test_the_key_is_used_exactly_when_the_guest_is_signed_in_nowhere(self):
        self.assertEqual(len(self.results), 56)
        for case, result in zip(self.cases, self.results):
            with self.subTest(**case):
                used = any(a.startswith("--auth-key=") for call in result["calls"] for a in call)
                self.assertEqual(used, signed_out(case) and bool(case["key"]))

    # Intent: the deploy stops with a plain message when the key is missing, expired or
    # already used, and needs none when windows-dev is already connected.
    def test_only_a_guest_that_could_not_join_is_told_to_save_a_new_key(self):
        for case, result in zip(self.cases, self.results):
            with self.subTest(**case):
                could_not_join = signed_out(case) and (not case["key"] or case["up"] != 0)
                self.assertEqual("1Password field tailscale/auth-key" in result["said"], could_not_join)

    def test_the_key_is_never_an_argument_in_a_message_or_left_on_disk(self):
        for case, result in zip(self.cases, self.results):
            with self.subTest(**case):
                self.assertNotIn(SECRET, json.dumps(result["calls"]))
                self.assertNotIn(SECRET, result["said"])
                self.assertFalse(result["left"])


@needs_ansible
class TailscalePlaybookTests(unittest.TestCase):
    def test_every_task_that_handles_the_auth_key_hides_its_log(self):
        holders = [t for t in plays_of(DEPLOYMENT / "tasks" / "tailscale.yml") if "TAILSCALE_AUTH_KEY" in json.dumps(t)]
        self.assertEqual([t["name"] for t in holders], ["Install Tailscale and join the tailnet"])
        self.assertIs(holders[0]["no_log"], True)

    def test_the_key_goes_to_the_guest_without_being_in_a_file_on_the_way(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            # Everything ansible writes on the computer that runs the deploy.
            machine, record, ssh = root / "machine", root / "record.jsonl", root / "ssh"
            machine.mkdir()
            ssh.write_text(SSH)
            ssh.chmod(0o755)
            variables = {"ansible_connection": "ssh", "ansible_shell_type": "powershell", "ansible_ssh_executable": str(ssh)}
            result = subprocess.run(
                [ANSIBLE, "-vvv", "--inventory", "windows-dev.invalid,", "--extra-vars", json.dumps(variables),
                 "--start-at-task", self.STEPS[0], str(DEPLOYMENT / "tailscale.yml")],
                capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=120,
                env=dict(os.environ, TAILSCALE_AUTH_KEY=SECRET, MACHINE=str(machine), RECORD=str(record),
                         TMPDIR=str(machine), ANSIBLE_HOME=str(machine / "home"), ANSIBLE_LOCAL_TEMP=str(machine / "local")))
            output = result.stdout + result.stderr
            self.assertTrue(record.exists(), output)
            calls = [json.loads(line) for line in record.read_text().splitlines()]
            left = [p.name for p in machine.rglob("*") if p.is_file() and SECRET.encode() in p.read_bytes()]
        (step,) = [c for c in calls if c["sent"]]
        self.assertIn(SECRET, json.dumps(sent_manifest(step["sent"])))
        self.assertEqual([f for c in calls for f in c["files"]] + left, [])
        self.assertNotIn(SECRET, json.dumps([c["argv"] for c in calls]))
        self.assertNotIn(SECRET, output)

    def listed(self, playbook):
        out = subprocess.run(
            [ANSIBLE, "--list-tasks", "--inventory", "localhost,", "--extra-vars", "windows_timezone=UTC", str(DEPLOYMENT / playbook)],
            check=True, capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout
        return [line.split("TAGS:")[0].strip() for line in out.splitlines() if "TAGS:" in line and not line.strip().startswith("play #")]

    STEPS = ["Install Tailscale and join the tailnet", "Report the tailnet connection"]

    def test_the_tailscale_playbook_runs_only_this_step(self):
        self.assertEqual(self.listed("tailscale.yml"), ["Wait for the guest to answer over SSH", *self.STEPS])

    def test_the_full_deploy_connects_before_the_steps_that_can_take_long_or_fail(self):
        names = self.listed("deploy.yml")
        start = names.index(self.STEPS[0])
        self.assertEqual(names[start:start + 2], self.STEPS)
        self.assertLess(start, names.index("Install the latest NVIDIA Game Ready driver"))


if __name__ == "__main__":
    unittest.main()
