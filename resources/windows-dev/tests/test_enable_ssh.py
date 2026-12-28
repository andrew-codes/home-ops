"""Checks of the SSH setup of the guest that need no Windows host.

enable-ssh.yml runs against stand-in `qm` and `pvesh` commands (fake_proxmox.py) that record
every call, lose answers on request and run what they are asked to start in PowerShell: the
play must hand the rendered script to the guest, report the script's real result whatever
answers get lost, and fail when the guest says SSH is not up. The scripts are also parsed and
run in parts with PowerShell. Run with `python3 -m unittest discover -s tests` from
resources/windows-dev.
"""

import base64
import itertools
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import fake_proxmox
import leftovers
from needs_ansible import needs_ansible

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "provision" / "enable-ssh.yml"
TEMPLATES = APP / "src" / "provision" / "templates"
ANSIBLE = shutil.which("ansible-playbook")
PWSH = shutil.which("pwsh")

KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto windows-dev's key: first"
SECOND_KEY = "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= second"


class PlayCase(unittest.TestCase):
    """Runs enable-ssh.yml against the stand-in Proxmox host."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        self.host_python = fake_proxmox.install(bin_dir)
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_ROOT=str(self.root / "vms"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )

    def plan(self, vm_id="30000", **plan):
        vm = self.root / "vms" / vm_id
        vm.mkdir(parents=True, exist_ok=True)
        (vm / "plan.json").write_text(json.dumps(plan))

    def run_play(self, hosts=("localhost",), **extra_vars):
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": str(self.host_python),
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "authorized_ssh_keys": [{"__ansible_unsafe": k} for k in (KEY, SECOND_KEY)],
                    "guest_agent_delay": 0,
                    "guest_result_delay": 1,
                    "guest_exec_timeout": 20,
                    **extra_vars,
                }
            )
        )
        return subprocess.run(
            [ANSIBLE, "-i", ",".join(hosts) + ",", "-f", "16", "-e", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root), stdin=subprocess.DEVNULL)

    def calls(self, vm_id="30000"):
        return [json.loads(line) for line in (self.root / "vms" / vm_id / "calls.jsonl").read_text().splitlines()]

    def starts(self, vm_id="30000"):
        return [c for c in self.calls(vm_id) if c["stdin"]]


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class EnableSshPlaybookTests(PlayCase):
    def test_it_hands_the_rendered_script_to_the_guest(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.calls()[0]["call"], ["qm", "guest", "cmd", "30000", "ping"])
        (start,) = self.starts()
        self.assertEqual(start["call"][:4], ["qm", "guest", "exec", "30000"])
        content = fake_proxmox.payload_of(start["stdin"])
        # Intent: HOO-3. The keys travel as base64 data, so a quote or colon in a
        # comment cannot reach the script text, and the decoded payload is the whole list.
        match = re.search(r"\$encoded = '([A-Za-z0-9+/=]*)'", content)
        self.assertIsNotNone(match)
        self.assertEqual(base64.b64decode(match.group(1)).decode().split("\n"), [KEY, SECOND_KEY])
        self.assertNotIn("windows-dev's", content)

    def test_a_template_marker_in_a_comment_reaches_the_script_as_data(self):
        # Intent: HOO-3. Comments are data: Ansible must not evaluate one on the controller.
        tricky = KEY + " {{ 7 * 7 }} {% if x %}"
        result = self.run_play(authorized_ssh_keys=[{"__ansible_unsafe": tricky}])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (start,) = self.starts()
        match = re.search(r"\$encoded = '([A-Za-z0-9+/=]*)'", fake_proxmox.payload_of(start["stdin"]))
        self.assertEqual(base64.b64decode(match.group(1)).decode(), tricky)

    def test_it_fails_when_the_guest_reports_that_ssh_is_not_up(self):
        self.plan(script="exit 1")
        result = self.run_play()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("(exit code 1)", result.stdout + result.stderr)
        self.assertIn("windows-dev-enable-ssh.log", result.stdout + result.stderr)

    def test_a_script_that_ends_without_an_exit_code_is_a_failure(self):
        # Intent: HOO-154, "must not report success when the script failed".
        for script, said in (("throw 'the disk is full'", "the disk is full"), ("'fell off the end'", "exit code none")):
            with self.subTest(script=script):
                shutil.rmtree(self.root / "vms", ignore_errors=True)
                self.plan(script=script)
                result = self.run_play()
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(said, result.stdout + result.stderr)

    def test_a_run_after_a_finished_one_reports_its_own_result(self):
        # Intent: HOO-154, "must be safe to run again": the first run's result stays in the guest.
        self.plan(script="exit 0")
        first = self.run_play()
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.plan(script="exit 1")
        second = self.run_play()
        self.assertNotEqual(second.returncode, 0, second.stdout + second.stderr)
        self.assertIn("(exit code 1)", second.stdout + second.stderr)

    def test_it_waits_a_bounded_time_for_the_guest_agent_then_fails_clearly(self):
        self.plan(ping_rc=255)
        result = self.run_play(guest_agent_retries=3)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("did not answer within", result.stdout + result.stderr)
        self.assertEqual([c["call"][:3] for c in self.calls()], [["qm", "guest", "cmd"]] * 4)  # first try + 3 retries

    def test_a_start_that_is_never_confirmed_is_not_a_success(self):
        # Intent: HOO-154, "must not report success when the script failed": here nobody knows.
        self.plan(start=["refused"] * 4)
        result = self.run_play(guest_agent_retries=3)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unknown whether the SSH setup script ran", " ".join((result.stdout + result.stderr).split()))

    def test_success_means_this_runs_script_exited_0_whatever_answers_are_lost(self):
        # Intent: HOO-154, "finishes and reports the real result even when the Proxmox guest
        # agent stops answering for a while during the run", and no success for a failed script.
        # Bounded check: every combination of up to two lost or refused starts, up to two
        # unanswered reads and each way the script can end, all in one play.
        endings = {
            "exits-0": ("exit 0", True),
            "exits-1": ("exit 1", False),
            "is-killed": ("Stop-Process -Id $PID -Force", False),
        }
        starts = [list(f) for n in range(3) for f in itertools.product(("lost", "refused"), repeat=n)]
        cases = {
            f"{'-'.join(faults) or 'started'}-{unanswered}-{ending}": (faults, unanswered, ending)
            for faults, unanswered, ending in itertools.product(starts, range(3), endings)
        }
        self.assertEqual(len(cases), 7 * 3 * 3)
        for case, (faults, unanswered, ending) in cases.items():
            # The script notes each time it is run before it ends the way the case says.
            script = f"Add-Content -Path '{self.root / 'vms' / case / 'runs'}' -Value ran; {endings[ending][0]}"
            self.plan(case, start=faults, read=unanswered, script=script)
        result = self.run_play(
            hosts=cases, vm_id="{{ inventory_hostname }}", guest_exec_timeout=9, guest_result_delay=3
        )
        recap = dict(re.findall(r"^(\S+)\s+: ok=.* failed=(\d+)", result.stdout, re.M))
        self.assertEqual(set(recap), set(cases), result.stdout[-3000:] + result.stderr)
        for case, (faults, _unanswered, ending) in cases.items():
            with self.subTest(case=case):
                self.assertEqual(recap[case] == "0", endings[ending][1])
                runs = (self.root / "vms" / case / "runs").read_text().split()
                # A killed copy left no result, so each start that reached the guest tries again.
                self.assertEqual(len(runs), 1 + faults.count("lost") if ending == "is-killed" else 1)


@needs_ansible
@unittest.skipUnless(PWSH, "pwsh is not installed")
class EnableSshReachabilityTests(PlayCase):
    """The play connects to the guest's port 22 from this host and names the firewall when it cannot."""

    def test_it_passes_when_the_guest_port_answers(self):
        with socket.socket() as server:
            server.bind(("127.0.0.1", 0))
            server.listen()
            result = self.run_play(guest_ip="127.0.0.1", guest_ssh_port=server.getsockname()[1])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("Get-NetFirewallRule", json.dumps(self.calls()[-1]["call"]))

    def test_it_names_the_firewall_profile_and_network_category_when_the_port_does_not_answer(self):
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        # Intent: HOO-154. The answer to a single agent call can get lost, here the first two.
        self.plan(diagnosis=2)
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
        self.plan(diagnosis=99)
        result = self.run_play(guest_ip="127.0.0.1", guest_ssh_port=port, guest_reach_timeout=2)
        output = result.stdout + result.stderr
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("does not answer from this host", output)
        self.assertIn("unknown, the guest did not answer", output)

    def test_it_skips_the_connection_test_without_a_guest_address(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertRegex(result.stdout, r"TASK \[Connect to the guest's SSH port\] \*+\nskipping")


@unittest.skipUnless(PWSH, "pwsh is not installed")
class RunOnceTests(unittest.TestCase):
    """Copies of run-enable-ssh.ps1 that meet in the guest, as real PowerShell processes.

    Intent: HOO-154, "must be safe to run again after a half-finished run": the play sends the
    start again when its answer is lost, and the operator runs the target again while the
    script of a stopped run is still going. The script is a stand-in that notes when it starts
    and ends; the lock and the results are the shipped wrapper's.
    """

    SCRIPT = "Add-Content '{log}' 'start {name}'; Start-Sleep -Seconds 3; Add-Content '{log}' 'end {name}'; exit {code}"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.temp = pathlib.Path(directory.name)
        self.log = self.temp / "log"

    def copy(self, run_id, name, code=0):
        text = (TEMPLATES / "run-enable-ssh.ps1.j2").read_text()
        for expression, value in {
            "{{ guest_result_path }}": rf"C:\Windows\Temp\windows-dev-enable-ssh.{run_id}.json",
            "{{ guest_script_path }}": r"C:\Windows\Temp\windows-dev-enable-ssh.ps1",
            "{{ guest_exec_timeout }}": "60",
            "{{ lookup('ansible.builtin.template', 'templates/enable-ssh.ps1.j2') | b64encode }}": "",
        }.items():
            self.assertIn(expression, text)
            text = text.replace(expression, value)
        self.assertNotIn("{{", text)
        script = self.SCRIPT.format(log=self.log, name=name, code=code)
        process = subprocess.Popen(
            [PWSH, "-NoProfile", "-Command", "& ([scriptblock]::Create([Console]::In.ReadToEnd()))"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        process.stdin.write(fake_proxmox.in_guest_temp(text, self.temp, script))
        process.stdin.close()
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def wait_for_log(self, line):
        deadline = time.monotonic() + 60
        while not (self.log.exists() and line in self.log.read_text().splitlines()):
            self.assertLess(time.monotonic(), deadline, f"no '{line}' in the log")
            time.sleep(0.05)

    def result(self, run_id):
        return json.loads((self.temp / f"windows-dev-enable-ssh.{run_id}.json").read_text())

    def test_a_start_sent_twice_runs_the_script_once(self):
        first = self.copy("a", "first")
        self.wait_for_log("start first")
        second = self.copy("a", "second", code=7)
        self.assertEqual((second.wait(60), first.wait(60)), (0, 0))
        self.assertEqual(self.log.read_text().splitlines(), ["start first", "end first"])
        self.assertEqual(self.result("a")["exitcode"], 0)

    def test_a_new_run_waits_for_the_script_of_the_last_one_and_keeps_its_own_result(self):
        first = self.copy("a", "first", code=1)
        self.wait_for_log("start first")
        second = self.copy("b", "second")
        self.assertEqual((second.wait(60), first.wait(60)), (0, 0))
        self.assertEqual(self.log.read_text().splitlines(), ["start first", "end first", "start second", "end second"])
        self.assertEqual((self.result("a")["exitcode"], self.result("b")["exitcode"]), (1, 0))

    def test_a_killed_script_leaves_no_result_and_does_not_block_the_next_start(self):
        first = self.copy("a", "first")
        self.wait_for_log("start first")
        first.kill()
        first.wait(60)
        self.assertEqual(list(self.temp.glob("*.json")), [])
        self.assertEqual(self.copy("a", "second").wait(60), 0)
        self.assertEqual(self.log.read_text().splitlines(), ["start first", "start second", "end second"])
        self.assertEqual(self.result("a")["exitcode"], 0)

    def test_it_clears_old_results_but_not_one_a_play_may_still_wait_for(self):
        for name, age in (("old", 2 * 86400), ("recent", 3600)):
            result = self.temp / f"windows-dev-enable-ssh.{name}.json"
            result.write_text("{}")
            os.utime(result, (time.time() - age,) * 2)
        self.assertEqual(self.copy("a", "first").wait(60), 0)
        self.assertEqual(
            sorted(p.name for p in self.temp.glob("*.json")),
            ["windows-dev-enable-ssh.a.json", "windows-dev-enable-ssh.recent.json"],
        )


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
        text = text.replace("""{{ guest_log_prefix | default("windows-dev") }}""", "windows-dev")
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
