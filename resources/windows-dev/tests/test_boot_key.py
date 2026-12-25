"""Tests of files/boot-key.py and press-boot-key.yml against stand-in `pvesh` and `qm`. No host contact."""

import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = APP / "src" / "provision" / "files" / "boot-key.py"
PLAYBOOK = APP / "src" / "provision" / "press-boot-key.yml"
ANSIBLE = shutil.which("ansible-playbook")

spec = importlib.util.spec_from_file_location("boot_key", SCRIPT)
boot_key = importlib.util.module_from_spec(spec)
spec.loader.exec_module(boot_key)


class PressTests(unittest.TestCase):
    def run_press(self, states, window=150):
        """Runs press() over a list of (status, uptime) answers; returns the result and the keys sent."""
        answers = iter(states)
        sent = []
        result = boot_key.press(
            "pve-next",
            "30000",
            "f12",
            window,
            2,
            status=lambda node, vmid: next(answers),
            send=lambda vmid, key: sent.append((vmid, key)),
            sleep=lambda seconds: None,
        )
        return result, sent

    def test_repeats_the_key_until_the_window_has_passed(self):
        result, sent = self.run_press([("running", 1), ("running", 3), ("running", 149), ("running", 151)])
        self.assertEqual(sent, [("30000", "f12")] * 3)
        self.assertEqual(result["pressed"], 3)

    def test_never_types_into_a_vm_that_has_been_up_a_while(self):
        result, sent = self.run_press([("running", 4000)])
        self.assertEqual(sent, [])
        self.assertEqual(result["pressed"], 0)

    def test_never_types_into_a_stopped_vm(self):
        result, sent = self.run_press([("stopped", 0)])
        self.assertEqual(sent, [])
        self.assertIn("stopped", result["reason"])

    def test_stops_when_the_vm_stops_midway(self):
        result, sent = self.run_press([("running", 2), ("stopped", 0)])
        self.assertEqual(len(sent), 1)
        self.assertEqual(result["pressed"], 1)


STUB = f"""#!{sys.executable}
import json, os, sys
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([name] + sys.argv[1:]) + "\\n")
if name == "pvesh":
    counter = os.environ["STUB_COUNTER"]
    count = int(open(counter).read()) if os.path.exists(counter) else 0
    open(counter, "w").write(str(count + 1))
    print(json.dumps({{"status": "running", "uptime": count * 60}}))
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class PressBootKeyPlaybookTests(unittest.TestCase):
    def test_sends_the_key_to_the_vm_while_it_boots(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            bin_dir = root / "bin"
            bin_dir.mkdir()
            for command in ("pvesh", "qm"):
                stub = bin_dir / command
                stub.write_text(STUB)
                stub.chmod(0o755)
            calls = root / "calls.jsonl"
            env = dict(
                os.environ,
                PATH=f"{bin_dir}:{os.environ['PATH']}",
                STUB_CALLS=str(calls),
                STUB_COUNTER=str(root / "counter"),
                ANSIBLE_LOCAL_TEMP=str(root / "tmp"),
                ANSIBLE_HOME=str(root / "home"),
                ANSIBLE_REMOTE_TMP=str(root / "remote"),
            )
            extra = {
                "ansible_connection": "local",
                "ansible_become": False,
                "ansible_python_interpreter": sys.executable,
                "boot_key_window": 100,
                "boot_key_interval": 0,
            }
            result = subprocess.run(
                [ANSIBLE, "--inventory", "localhost,", "--extra-vars", json.dumps(extra), str(PLAYBOOK)],
                capture_output=True,
                text=True,
                env=env, stdin=subprocess.DEVNULL)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            logged = [json.loads(line) for line in calls.read_text().splitlines()]
            self.assertIn(["qm", "sendkey", "30000", "f12"], logged)
            self.assertEqual([c for c in logged if c[0] == "qm"], [["qm", "sendkey", "30000", "f12"]] * 2)
            self.assertIn("Sent 2 key presses", result.stdout)


if __name__ == "__main__":
    unittest.main()
