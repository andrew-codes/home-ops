"""Runs the join part of src/deployment/tasks/tailscale.yml on localhost against a stand-in `tailscale`.

The stand-in answers `status --json` from a table and, on `up`, records its argv, the mode of
the auth key file it was pointed at and that file's content. The tests check what the
captain relies on: the key is read from a 0600 file and never appears on a command line or in
the play output, the file is gone afterwards even when `up` fails, `up` is not called for a node
that is already connected, and nothing beyond a plain join is switched on. The install tasks
before the status check need root and apt, so the play starts at the status check. Skipped
without `ansible-playbook`. Run with `python3 -m unittest discover -s tests` from
resources/firstmate-vm.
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
TASKS = APP / "src" / "deployment" / "tasks" / "tailscale.yml"
ANSIBLE = shutil.which("ansible-playbook")
SECRET = "tskey-auth-kSECRETvalue123-notForLogs"

WRAPPER = f"""- hosts: localhost
  connection: local
  gather_facts: false
  vars:
    tailscale_hostname: firstmate
  tasks:
    - ansible.builtin.import_tasks: {TASKS}
"""

STUB = f"""#!{sys.executable}
import json, os, stat, sys
argv = sys.argv[1:]
if argv[:1] == ["status"]:
    sys.stdout.write(os.environ["STUB_STATUS"])
    sys.exit(int(os.environ.get("STUB_STATUS_RC", "0")))
record = {{"argv": argv}}
for arg in argv:
    if arg.startswith("--auth-key=file:"):
        path = arg.split("file:", 1)[1]
        record["key_path"] = path
        record["key_mode"] = oct(stat.S_IMODE(os.stat(path).st_mode))
        record["key_content"] = open(path).read()
with open(os.environ["STUB_RECORD"], "a") as out:
    out.write(json.dumps(record) + "\\n")
sys.exit(int(os.environ.get("STUB_UP_RC", "0")))
"""


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class TailscaleJoinTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "tailscale"
        stub.write_text(STUB)
        stub.chmod(0o755)
        (self.root / "play.yml").write_text(WRAPPER)
        self.record = self.root / "record.jsonl"
        self.tmp = self.root / "tmp"
        self.tmp.mkdir()
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            TMPDIR=str(self.tmp),
            ANSIBLE_LOCAL_TEMP=str(self.root / "ansible-tmp"),
            ANSIBLE_HOME=str(self.root / "ansible-home"),
            STUB_RECORD=str(self.record),
            STUB_STATUS=json.dumps({"BackendState": "NeedsLogin"}),
        )

    def run_play(self, key=SECRET, **env):
        extra = {"tailscale_auth_key": key} if key is not None else {}
        return subprocess.run(
            [ANSIBLE, "--start-at-task", "Ask the daemon whether the node is connected",
             "--extra-vars", json.dumps(extra), "--inventory", "localhost,", str(self.root / "play.yml")],
            capture_output=True,
            text=True,
            env=dict(self.env, **env), stdin=subprocess.DEVNULL)

    def calls(self):
        if not self.record.exists():
            return []
        return [json.loads(line) for line in self.record.read_text().splitlines()]

    def test_the_key_is_read_from_a_private_file_and_never_shown(self):
        result = self.run_play()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (call,) = self.calls()
        self.assertEqual(call["key_mode"], "0o600")
        self.assertEqual(call["key_content"], SECRET)
        self.assertNotIn(SECRET, " ".join(call["argv"]))
        self.assertIn("--hostname=firstmate", call["argv"])
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_the_key_file_is_removed_after_a_join(self):
        self.run_play()
        (call,) = self.calls()
        self.assertFalse(pathlib.Path(call["key_path"]).exists())
        self.assertFalse(pathlib.Path(call["key_path"]).parent.exists())

    def test_the_key_file_is_removed_and_the_key_hidden_when_up_fails(self):
        result = self.run_play(STUB_UP_RC="1")
        self.assertNotEqual(result.returncode, 0)
        (call,) = self.calls()
        self.assertEqual(call["key_mode"], "0o600")
        self.assertFalse(pathlib.Path(call["key_path"]).parent.exists())
        self.assertEqual(list(self.tmp.iterdir()), [])
        self.assertNotIn(SECRET, result.stdout + result.stderr)

    def test_a_connected_node_is_left_alone_and_needs_no_key(self):
        result = self.run_play(key=None, STUB_STATUS=json.dumps({"BackendState": "Running"}))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.calls(), [])

    def test_an_unconnected_node_without_a_key_fails_without_joining(self):
        result = self.run_play(key="")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_a_multi_line_key_is_refused(self):
        result = self.run_play(key=SECRET + "\n--ssh")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_the_join_switches_on_nothing_else(self):
        self.run_play()
        (call,) = self.calls()
        self.assertEqual(call["argv"][0], "up")
        self.assertEqual(sorted(a.split("=")[0] for a in call["argv"][1:]), ["--auth-key", "--hostname"])


if __name__ == "__main__":
    unittest.main()
