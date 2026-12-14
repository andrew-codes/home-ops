"""Runs src/deployment/verify.yml on localhost against stand-in system commands.

The stand-ins (`systemctl`, `id`, `passwd`, `visudo`, `sshd`, `ss`, `dpkg-query`,
`infinitary`, `tailscale`, `Xvfb`, `nproc`, `df`) answer from a table, so the tests check the
playbook's own logic: which results PASS, which FAIL, that devtools shows as a
named FAIL until its profile is recorded, and that the play fails when any check fails. Needs
`ansible-playbook` (skipped without it). Run with `python3 -m unittest discover -s tests`
from resources/firstmate-vm.
"""

import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
PLAYBOOK = APP / "src" / "deployment" / "verify.yml"
ANSIBLE = shutil.which("ansible-playbook")
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOperatorKeyForTests operator"

STUB = f"""#!{sys.executable}
import json, os, sys
name = os.path.basename(sys.argv[0])
argv = sys.argv[1:]
answers = json.load(open(os.environ["STUB_ANSWERS"]))
for length in range(len(argv), -1, -1):
    answer = answers.get(" ".join([name] + argv[:length]))
    if answer is not None:
        break
answer = answer or {{"rc": 127}}
sys.stdout.write(answer.get("stdout", ""))
sys.exit(answer.get("rc", 0))
"""

COMMANDS = ("systemctl", "id", "passwd", "visudo", "sshd", "ss", "dpkg-query", "infinitary", "Xvfb", "nproc", "df", "tailscale")

HEALTHY = {
    "systemctl is-active qemu-guest-agent": {"stdout": "active\n"},
    "systemctl is-active lightdm": {"stdout": "active\n"},
    "systemctl is-active xrdp": {"stdout": "active\n"},
    "systemctl get-default": {"stdout": "graphical.target\n"},
    "id -nG dev": {"stdout": "dev sudo users\n"},
    "passwd -S dev": {"stdout": "dev P 2026-12-14 0 99999 7 -1\n"},
    "visudo -cf": {"stdout": "parsed OK\n"},
    "sshd -T": {"stdout": "port 22\npasswordauthentication no\npermitrootlogin without-password\n"},
    "ss -H -ltn": {"stdout": "LISTEN 0 128 127.0.0.1:3389 0.0.0.0:*\n"},
    "tailscale version": {"stdout": "1.104.7\n"},
    "systemctl is-active tailscaled": {"stdout": "active\n"},
    "tailscale status --json": {
        "stdout": json.dumps({"BackendState": "Running", "Self": {"DNSName": "firstmate.example.ts.net."}})
    },
    "dpkg-query --show": {"stdout": "0.8.18\n"},
    "infinitary --version": {"stdout": "0.8.18\n"},
    "Xvfb": {"stdout": ""},
    "nproc": {"stdout": "32\n"},
    "df -BG --output=size /": {"stdout": "Size\n 490G\n"},
}


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in COMMANDS:
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_ANSWERS=str(self.root / "answers.json"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )
        self.answers = dict(HEALTHY)
        self.keys = self.root / "authorized_keys"
        self.keys.write_text(f"{KEY}\n")
        self.nix = self.root / "nix"
        self.nix.write_text("#!/bin/sh\n")
        self.nix.chmod(0o755)
        self.profile = self.root / "devtools-profile"

    def run_play(self, variables=None):
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "ansible_connection": "local",
                    "ansible_become": False,
                    "admin_username": "dev",
                    "admin_ssh_public_key": KEY,
                    "authorized_keys_file": str(self.keys),
                    "devtools_profile_file": str(self.profile),
                    "sudoers_file": str(self.root / "sudoers"),
                    "nix_binary": str(self.nix),
                    **(variables or {}),
                }
            )
        )
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        return subprocess.run(
            [ANSIBLE, "--inventory", "localhost,", "--extra-vars", f"@{extra}", str(PLAYBOOK)],
            env=self.env,
            capture_output=True,
            text=True,
        )

    def lines(self, result):
        text = result.stdout.replace('\\"', '"')
        return [
            line.split('"msg": "', 1)[1].rstrip('",')
            for line in text.splitlines()
            if '"msg": "PASS' in line or '"msg": "FAIL' in line
        ]

    def failing(self, result):
        return [line for line in self.lines(result) if line.startswith("FAIL")]

    def test_fails_on_devtools_alone_while_no_profile_is_recorded(self):
        result = self.run_play()
        failing = self.failing(result)
        self.assertEqual(len(failing), 1, result.stdout)
        self.assertIn("devtools personal profile is applied", failing[0])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("1 of", result.stdout)

    def test_passes_completely_once_the_profile_is_recorded(self):
        self.profile.write_text("personal\n")
        result = self.run_play()
        self.assertEqual(self.failing(result), [], result.stdout)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_a_different_profile_recorded_fails(self):
        self.profile.write_text("work\n")
        result = self.run_play()
        self.assertEqual(len(self.failing(result)), 1)

    def test_reports_a_stopped_guest_agent(self):
        self.answers["systemctl is-active qemu-guest-agent"] = {"stdout": "inactive\n", "rc": 3}
        failing = self.failing(self.run_play())
        self.assertTrue(any("guest agent" in line for line in failing), failing)

    def test_reports_a_missing_password(self):
        self.answers["passwd -S dev"] = {"stdout": "dev L 2026-12-14 0 99999 7 -1\n"}
        failing = self.failing(self.run_play())
        self.assertTrue(any("has a password set" in line for line in failing), failing)

    def test_reports_a_missing_operator_key(self):
        self.keys.write_text("ssh-ed25519 AAAAsomeoneelse other\n")
        failing = self.failing(self.run_play())
        self.assertTrue(any("SSH key is authorised" in line for line in failing), failing)

    def test_reports_ssh_passwords_allowed(self):
        self.answers["sshd -T"] = {"stdout": "passwordauthentication yes\npermitrootlogin yes\n"}
        self.profile.write_text("personal\n")
        failing = self.failing(self.run_play())
        self.assertEqual(len(failing), 2, failing)

    def test_reports_xrdp_listening_beyond_loopback(self):
        self.answers["ss -H -ltn"] = {
            "stdout": "LISTEN 0 128 127.0.0.1:3389 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:3389 0.0.0.0:*\n"
        }
        failing = self.failing(self.run_play())
        self.assertTrue(any("listens on" in line for line in failing), failing)

    def test_reports_no_xrdp_listener(self):
        self.answers["ss -H -ltn"] = {"stdout": ""}
        failing = self.failing(self.run_play())
        self.assertTrue(any("listens on" in line for line in failing), failing)

    def test_reports_infinitary_older_than_the_pinned_version(self):
        self.answers["dpkg-query --show"] = {"stdout": "0.8.2\n"}
        self.answers["infinitary --version"] = {"stdout": "0.8.2\n"}
        failing = self.failing(self.run_play())
        self.assertTrue(any("Infinitary" in line for line in failing), failing)

    def test_accepts_infinitary_newer_than_the_pinned_version_after_a_self_update(self):
        self.answers["dpkg-query --show"] = {"stdout": "0.9.1\n"}
        self.answers["infinitary --version"] = {"stdout": "0.9.1\n"}
        self.profile.write_text("personal\n")
        self.assertEqual(self.failing(self.run_play()), [])

    def test_reports_infinitary_not_installed(self):
        self.answers["dpkg-query --show"] = {"stdout": "", "rc": 1}
        failing = self.failing(self.run_play())
        self.assertTrue(any("Infinitary" in line for line in failing), failing)

    def test_reports_the_wrong_cpu_count(self):
        self.answers["nproc"] = {"stdout": "8\n"}
        failing = self.failing(self.run_play())
        self.assertTrue(any("32 CPUs" in line for line in failing), failing)

    def test_reports_tailscale_not_installed(self):
        self.answers["tailscale version"] = {"rc": 127}
        self.answers["tailscale status --json"] = {"rc": 127}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("Tailscale is installed" in line for line in failing), failing)

    def test_reports_a_stopped_tailscaled(self):
        self.answers["systemctl is-active tailscaled"] = {"stdout": "inactive\n", "rc": 3}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("tailscaled is running" in line for line in failing), failing)

    def test_reports_a_node_that_is_not_connected(self):
        self.answers["tailscale status --json"] = {"stdout": json.dumps({"BackendState": "NeedsLogin"})}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("connected to a tailnet as firstmate" in line for line in failing), failing)

    def test_reports_a_daemon_that_does_not_answer(self):
        self.answers["tailscale status --json"] = {"rc": 1}
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("connected to a tailnet as firstmate" in line for line in failing), failing)

    def test_reports_the_wrong_tailnet_name(self):
        self.answers["tailscale status --json"] = {
            "stdout": json.dumps({"BackendState": "Running", "Self": {"DNSName": "firstmate-1.example.ts.net."}})
        }
        failing = self.failing(self.run_play({"devtools_enabled": True}))
        self.assertTrue(any("connected to a tailnet as firstmate" in line for line in failing), failing)

    def test_does_not_need_the_tailscale_auth_key(self):
        result = self.run_play()
        self.assertNotIn("tailscale_auth_key", result.stdout + result.stderr)

    def test_does_not_need_the_admin_password(self):
        result = self.run_play()
        self.assertNotIn("admin_password", result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
