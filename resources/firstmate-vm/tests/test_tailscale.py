"""Runs the join part of src/deployment/tasks/tailscale.yml on localhost against a stand-in `tailscale`.

The stand-in answers `status --json` from a table and, on `up`, records its arguments, the key
it reads from where --auth-key points, and every file that holds the key while it runs. The
rule these tests hold, from the goal of the change that made them: the auth key reaches
Tailscale without being on a command line, in the output or in a file. Nothing cleans up after
an interrupted play, so no file may hold the key while `up` runs either. The install tasks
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

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
TASKS = APP / "src" / "deployment" / "tasks" / "tailscale.yml"
ANSIBLE = shutil.which("ansible-playbook")
KEY = "tskey-auth-kTestNotReal-abcdef"

WRAPPER = f"""- hosts: localhost
  gather_facts: false
  vars:
    tailscale_hostname: firstmate
    tailscale_status_retries: 1
    tailscale_status_delay: 0
  tasks:
    - ansible.builtin.import_tasks: {TASKS}
"""

STAND_IN = f"""#!{sys.executable}
import json, os, pathlib, sys
argv = sys.argv[1:]
if argv[:1] == ["status"]:
    sys.stdout.write(json.dumps({{"BackendState": os.environ["STATE"], "HaveNodeKey": os.environ["HAVE_NODE_KEY"] == "true"}}))
    sys.exit(0)
source = next(a.split("file:", 1)[1] for a in argv if a.startswith("--auth-key=file:"))
key = open(source).read().strip()
files = [str(p) for p in pathlib.Path(os.environ["MACHINE"]).rglob("*")
         if p.is_file() and key.encode() in p.read_bytes()]
with open(os.environ["RECORD"], "a") as out:
    out.write(json.dumps({{"argv": argv, "key": key, "files": files}}) + "\\n")
print(os.environ["SAYS"], file=sys.stderr)
sys.exit(int(os.environ["EXIT_CODE"]))
"""

# What Tailscale says for each ending. The last quotes the key back.
ENDINGS = {
    "joined": (0, ""),
    "key refused": (1, "backend error: authkey expired"),
    "key refused and quoted": (1, f"backend error: invalid key: {KEY}"),
}


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class TailscaleJoinTests(unittest.TestCase):
    def run_play(self, key=KEY, state="NeedsLogin", exit_code=0, says="", have_node_key=False):
        """Returns ansible's exit code, all it printed at -vvv, what each `tailscale up`
        recorded, and the files holding the key afterwards."""
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            # Everything ansible writes, on either end of the connection.
            machine = root / "machine"
            (root / "bin").mkdir()
            machine.mkdir()
            stand_in = root / "bin" / "tailscale"
            stand_in.write_text(STAND_IN)
            stand_in.chmod(0o755)
            (root / "play.yml").write_text(WRAPPER)
            # How scripts/deploy.ts hands over the key.
            environment = {k: v for k, v in os.environ.items() if k != "TAILSCALE_AUTH_KEY"}
            if key is not None:
                environment["TAILSCALE_AUTH_KEY"] = key
            record = root / "record.jsonl"
            record.touch()
            result = subprocess.run(
                [ANSIBLE, "-vvv", "--inventory", "localhost,",
                 "--start-at-task", "Wait for a settled Tailscale status",
                 "--extra-vars", json.dumps({
                     "ansible_connection": "local", "ansible_python_interpreter": sys.executable}),
                 str(root / "play.yml")],
                capture_output=True, text=True, stdin=subprocess.DEVNULL,
                env=dict(environment, PATH=f"{root / 'bin'}:{os.environ['PATH']}",
                         TMPDIR=str(machine), ANSIBLE_HOME=str(machine / "home"),
                         ANSIBLE_LOCAL_TEMP=str(machine / "local"),
                         ANSIBLE_REMOTE_TMP=str(machine / "remote"),
                         MACHINE=str(machine), RECORD=str(record), STATE=state, SAYS=says,
                         HAVE_NODE_KEY=str(have_node_key).lower(),
                         EXIT_CODE=str(exit_code)))
            left = [p.name for p in machine.rglob("*")
                    if p.is_file() and KEY.encode() in p.read_bytes()]
            calls = [json.loads(line) for line in record.read_text().splitlines()]
        return result.returncode, result.stdout + result.stderr, calls, left

    def test_the_key_reaches_tailscale_unseen_however_the_join_ends(self):
        for ending, (exit_code, says) in ENDINGS.items():
            with self.subTest(ending=ending):
                returncode, output, calls, left = self.run_play(exit_code=exit_code, says=says)
                self.assertEqual(returncode == 0, ending == "joined", output)
                (call,) = calls
                self.assertEqual(call["key"], KEY)
                self.assertNotIn(KEY, " ".join(call["argv"]))
                self.assertEqual(call["files"], [])
                self.assertEqual(left, [])
                self.assertNotIn(KEY, output)

    def test_a_connected_node_is_left_alone_and_needs_no_key(self):
        returncode, output, calls, _ = self.run_play(key="", state="Running")
        self.assertEqual(returncode, 0, output)
        self.assertEqual(calls, [])

    def test_an_unsettled_node_does_not_join(self):
        # The Tailscale update plan requires an enrolled node not to be rejoined.
        for state in ("Starting", "Stopped", "NoState"):
            with self.subTest(state=state):
                returncode, output, calls, _ = self.run_play(state=state)
                self.assertNotEqual(returncode, 0, output)
                self.assertEqual(calls, [])

    def test_an_existing_node_key_is_not_rejoined_when_login_is_needed(self):
        # The Tailscale update plan requires an enrolled node not to be rejoined.
        returncode, output, calls, _ = self.run_play(state="NeedsLogin", have_node_key=True)
        self.assertNotEqual(returncode, 0, output)
        self.assertEqual(calls, [])

    def test_an_unconnected_node_without_a_key_fails_without_joining(self):
        for key in (None, ""):
            with self.subTest(key=key):
                returncode, output, calls, _ = self.run_play(key=key)
                self.assertNotEqual(returncode, 0)
                self.assertEqual(calls, [])
                self.assertIn("firstmate-vm/tailscale-auth-key is empty", output)

    def test_a_multi_line_key_is_refused(self):
        returncode, output, calls, _ = self.run_play(key=KEY + "\n--ssh")
        self.assertNotEqual(returncode, 0)
        self.assertEqual(calls, [])
        self.assertNotIn(KEY, output)

    def test_the_join_switches_on_nothing_else(self):
        _, _, (call,), _ = self.run_play()
        self.assertEqual(call["argv"], ["up", "--auth-key=file:/dev/stdin", "--hostname=firstmate"])


if __name__ == "__main__":
    unittest.main()
