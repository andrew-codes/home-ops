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
                    "authorized_ssh_keys": [KEY, SECOND_KEY],
                    **extra_vars,
                }
            )
        )
        return subprocess.run(
            [ANSIBLE, "-i", "localhost,", "-e", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root),
        )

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
            return subprocess.run([PWSH, "-NoProfile", "-Command", check], capture_output=True, text=True)

    def test_enable_ssh_parses(self):
        result = self.parses("enable-ssh.ps1.j2")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_firstlogon_parses(self):
        result = self.parses("firstlogon.ps1.j2")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
