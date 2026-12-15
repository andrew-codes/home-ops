"""Checks of the SSH setup of the guest that need no Windows host.

enable-ssh.yml runs against stand-in `qm` and `pvesh` commands that record every call:
the play must write the rendered script into the guest, run it through the guest agent,
and fail when the guest says SSH is not up. The script itself is parsed with PowerShell
when `pwsh` is installed. Run with `python3 -m unittest discover -s tests` from
resources/windows-dev.
"""

import base64
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "provision" / "enable-ssh.yml"
TEMPLATES = APP / "src" / "provision" / "templates"
ANSIBLE = shutil.which("ansible-playbook")
PWSH = shutil.which("pwsh")

STUB = f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([name] + argv) + "\\n")
if name == "qm" and argv[:2] == ["guest", "cmd"]:
    sys.stderr.write("QEMU guest agent is not running")
    sys.exit(int(os.environ.get("STUB_PING_RC", "0")))
if name == "qm" and argv[:2] == ["guest", "exec"]:
    if os.environ.get("STUB_NO_DIAGNOSIS") and any("Get-NetFirewallRule" in a for a in argv):
        sys.exit(1)
    sys.stdout.write(json.dumps({{"exited": 1, "exitcode": int(os.environ["STUB_EXITCODE"]), "out-data": "Firewall rule OpenSSH-Server-In-TCP: enabled=True profile=Private\\nNetwork Ethernet: Public"}}))
sys.exit(0)
"""

KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto windows-dev's key: first"
SECOND_KEY = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= second"


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class EnableSshPlaybookTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("qm", "pvesh"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.calls_file = self.root / "calls.jsonl"
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_CALLS=str(self.calls_file),
            STUB_EXITCODE="0",
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )

    def run_play(self, exitcode=0, **extra_vars):
        self.env["STUB_EXITCODE"] = str(exitcode)
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "authorized_ssh_keys": [{"__ansible_unsafe": k} for k in (KEY, SECOND_KEY)],
                    **extra_vars,
                }
            )
        )
        return subprocess.run(
            [ANSIBLE, "-i", "localhost,", "-e", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root), stdin=subprocess.DEVNULL)

    def calls(self):
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    def test_it_writes_the_script_into_the_guest_then_runs_it_there(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        calls = self.calls()
        self.assertEqual(calls[0], ["qm", "guest", "cmd", "30000", "ping"])
        (write,) = [c for c in calls if c[0] == "pvesh"]
        self.assertEqual(write[:3], ["pvesh", "create", "/nodes/pve-next/qemu/30000/agent/file-write"])
        self.assertEqual(write[write.index("--file") + 1], r"C:\Windows\Temp\enable-ssh.ps1")
        content = write[write.index("--content") + 1]
        # Intent: HOO-3. The keys travel as base64 data, so a quote or colon in a
        # comment cannot reach the script text, and the decoded payload is the whole list.
        match = re.search(r"\$encoded = '([A-Za-z0-9+/=]*)'", content)
        self.assertIsNotNone(match)
        self.assertEqual(base64.b64decode(match.group(1)).decode().split("\n"), [KEY, SECOND_KEY])
        self.assertNotIn("windows-dev's", content)
        (run,) = [c for c in calls if c[:3] == ["qm", "guest", "exec"]]
        self.assertEqual(run[run.index("--") + 1 :][-2:], ["-File", r"C:\Windows\Temp\enable-ssh.ps1"])
        self.assertLess(calls.index(write), calls.index(run))

    def test_a_template_marker_in_a_comment_reaches_the_script_as_data(self):
        # Intent: HOO-3. Comments are data: Ansible must not evaluate one on the controller.
        tricky = KEY + " {{ 7 * 7 }} {% if x %}"
        result = self.run_play(authorized_ssh_keys=[{"__ansible_unsafe": tricky}])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (write,) = [c for c in self.calls() if c[0] == "pvesh"]
        content = write[write.index("--content") + 1]
        match = re.search(r"\$encoded = '([A-Za-z0-9+/=]*)'", content)
        self.assertEqual(base64.b64decode(match.group(1)).decode(), tricky)

    def test_it_fails_when_the_guest_reports_that_ssh_is_not_up(self):
        result = self.run_play(exitcode=1)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("windows-dev-enable-ssh.log", result.stdout + result.stderr)

    def test_it_waits_a_bounded_time_for_the_guest_agent_then_fails_clearly(self):
        self.env["STUB_PING_RC"] = "255"
        result = self.run_play(guest_agent_retries=3, guest_agent_delay=0)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not answer within", result.stdout + result.stderr)
        calls = self.calls()
        self.assertEqual(len([c for c in calls if c[:3] == ["qm", "guest", "cmd"]]), 4)  # first try + 3 retries
        self.assertEqual([c for c in calls if c[0] == "pvesh"], [])

    def test_it_goes_on_once_the_guest_agent_answers(self):
        result = self.run_play(guest_agent_retries=3, guest_agent_delay=0)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class EnableSshReachabilityTests(EnableSshPlaybookTests):
    """The play connects to the guest's port 22 from this host and names the firewall when it cannot."""

    test_it_writes_the_script_into_the_guest_then_runs_it_there = None
    test_it_fails_when_the_guest_reports_that_ssh_is_not_up = None
    test_it_waits_a_bounded_time_for_the_guest_agent_then_fails_clearly = None
    test_it_goes_on_once_the_guest_agent_answers = None

    def test_it_passes_when_the_guest_port_answers(self):
        with socket.socket() as server:
            server.bind(("127.0.0.1", 0))
            server.listen()
            result = self.run_play(guest_ip="127.0.0.1", guest_ssh_port=server.getsockname()[1])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(len([c for c in self.calls() if c[:3] == ["qm", "guest", "exec"]]), 1)

    def test_it_names_the_firewall_profile_and_network_category_when_the_port_does_not_answer(self):
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        result = self.run_play(guest_ip="127.0.0.1", guest_ssh_port=port, guest_reach_timeout=2)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("does not answer from this host", output)
        self.assertIn("profile=Private", output)
        self.assertIn("Network Ethernet: Public", output)
        self.assertIn("Set-NetFirewallRule -Name OpenSSH-Server-In-TCP -Profile Any", output)

    def test_it_still_names_the_problem_when_the_guest_gives_no_diagnosis(self):
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        self.env["STUB_NO_DIAGNOSIS"] = "1"
        result = self.run_play(guest_ip="127.0.0.1", guest_ssh_port=port, guest_reach_timeout=2)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("does not answer from this host", output)
        self.assertIn("unknown, the guest did not answer", output)

    def test_it_skips_the_connection_test_without_a_guest_address(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(len([c for c in self.calls() if c[:3] == ["qm", "guest", "exec"]]), 1)


@unittest.skipUnless(PWSH, "pwsh is not installed")
class ScriptSyntaxTests(unittest.TestCase):
    def render(self, name):
        # The only template expression in these scripts is the key (no jinja2 needed).
        text = (TEMPLATES / name).read_text()
        return text.replace("""{{ authorized_ssh_keys | join("\\n") | b64encode }}""", base64.b64encode(KEY.encode()).decode())

    def parses(self, name):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "script.ps1"
            path.write_text(self.render(name))
            check = (
                "$e = $null; [System.Management.Automation.Language.Parser]::ParseFile("
                f"'{path}', [ref]$null, [ref]$e) | Out-Null; if ($e) {{ $e | Out-String; exit 1 }}"
            )
            return subprocess.run([PWSH, "-NoProfile", "-Command", check], capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def test_enable_ssh_parses(self):
        result = self.parses("enable-ssh.ps1.j2")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_firstlogon_parses(self):
        result = self.parses("firstlogon.ps1.j2")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


@unittest.skipUnless(PWSH, "pwsh is not installed")
class AuthorizeKeysStepTests(unittest.TestCase):
    """Runs the script's real key step in PowerShell against a temporary ProgramData.

    Intent: HOO-3. A repair keeps the keys and ACL already on the guest, adds only the
    configured keys it lacks, and fails when it cannot write them. Only `icacls.exe` is a
    stand-in (it records its calls); the step's own text is cut out of the shipped template.
    """

    def run_step(self, existing=None, keys=(KEY, SECOND_KEY), existing_is_directory=False, acl_exit=0, read_only=False):
        text = (TEMPLATES / "enable-ssh.ps1.j2").read_text()
        payload = base64.b64encode("\n".join(keys).encode()).decode()
        text = text.replace("""{{ authorized_ssh_keys | join("\\n") | b64encode }}""", payload)
        self.assertNotIn("{{", text)
        invoke_step = text[text.index("function Invoke-Step") : text.index("function Test-Sshd")]
        step = text[text.index("$keysOk = Invoke-Step") : text.index("Invoke-Step 'Run sshd")]
        outcome = text[text.index("# 3. The outcome.") :]
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            ssh = root / "ssh"
            ssh.mkdir()
            target = ssh / "administrators_authorized_keys"
            if existing_is_directory:
                target.mkdir()
            elif existing is not None:
                target.write_bytes(existing)
                if read_only:
                    target.chmod(0o444)
            script = root / "step.ps1"
            script.write_text(
                "$ErrorActionPreference = 'Continue'\n"
                f"$env:ProgramData = '{root}'\n"
                "function Write-Log([string]$Message) { }\n"
                f"{invoke_step}\n"
                f"function icacls.exe {{ Add-Content -Path '{root / 'icacls.log'}' -Value ($args -join ' '); $global:LASTEXITCODE = {acl_exit} }}\n"
                # Port 22 listens, so the shipped outcome decides the exit code from the key step alone.
                "function Get-NetTCPConnection { 'listening' }\n"
                "function Start-Sleep { }\n"
                f"{step}\n"
                f"{outcome}\n"
            )
            result = subprocess.run([PWSH, "-NoProfile", "-File", str(script)], capture_output=True, text=True, stdin=subprocess.DEVNULL)
            content = target.read_bytes() if target.is_file() else None
            left_behind = sorted(entry.name for entry in ssh.iterdir())
            acl = (root / "icacls.log").read_text() if (root / "icacls.log").exists() else ""
        self.left_behind = left_behind
        return result, content, acl

    def test_a_new_file_gets_every_key_and_the_administrators_acl(self):
        result, content, acl = self.run_step()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(content, f"{KEY}\r\n{SECOND_KEY}\r\n".encode())  # UTF-8, no byte order mark
        self.assertIn("/inheritance:r /grant Administrators:F /grant SYSTEM:F", acl)
        # The ACL goes on a staging file that is renamed into place afterwards.
        self.assertIn("administrators_authorized_keys.new /inheritance:r", acl)

    def test_an_existing_file_keeps_its_keys_and_acl_and_gains_only_missing_keys(self):
        other = b"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEYOTHERKEY0 other"
        existing = other + b"\r\n" + KEY.split(" ")[0].encode() + b" " + KEY.split(" ")[1].encode() + b" old comment"
        result, content, acl = self.run_step(existing=existing)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            content.decode().split("\r\n"),
            [other.decode(), KEY.split(" ")[0] + " " + KEY.split(" ")[1] + " old comment", SECOND_KEY, ""],
        )
        self.assertEqual(acl, "")

    def test_a_complete_file_is_left_unchanged(self):
        existing = f"{SECOND_KEY}\r\n{KEY}\r\n".encode()
        result, content, acl = self.run_step(existing=existing)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(content, existing)
        self.assertEqual(acl, "")

    def test_it_fails_when_the_keys_cannot_be_written(self):
        result, _content, _acl = self.run_step(existing_is_directory=True)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)

    def test_a_failed_acl_removes_the_new_file_so_a_retry_sets_it_again(self):
        result, _content, acl = self.run_step(acl_exit=5)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("/inheritance:r", acl)
        self.assertEqual(self.left_behind, [], "neither the final file nor its staging file is left")

    def test_a_failed_append_leaves_the_existing_keys_untouched(self):
        existing = f"{SECOND_KEY}\r\n".encode()
        result, content, _acl = self.run_step(existing=existing, keys=(KEY,), read_only=True)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertEqual(content, existing)

    def test_a_key_differing_only_in_letter_case_is_not_present(self):
        swapped = KEY.split(" ")[1].swapcase()
        existing = f"{KEY.split(' ')[0]} {swapped} lookalike\r\n".encode()
        result, content, _acl = self.run_step(existing=existing, keys=(KEY,))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(content.decode().split("\r\n"), [existing.decode().strip(), KEY, ""])

    def test_it_fails_without_a_key(self):
        result, _content, _acl = self.run_step(keys=())
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
