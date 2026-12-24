"""Runs the join at the end of src/deployment/index.yml with ansible on localhost and a
stand-in `tailscale`. No host contact.

The stand-in records its arguments, the key it reads from where --auth-key points, and every
file that holds the key while it runs. The rule these tests hold, from the goal of the change:
the auth key reaches Tailscale without ever being on a command line, in the output or in a
file, however the join ends. The tasks before the join need root and apt, so the play starts
at the key check. Skipped without `ansible-playbook`.
"""

import itertools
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

PLAY = pathlib.Path(__file__).resolve().parent.parent / "src/deployment/index.yml"
ANSIBLE = shutil.which("ansible-playbook")
KEY = "tskey-auth-kTestNotReal-abcdef"

STAND_IN = f"""#!{sys.executable}
import json, os, pathlib, sys
argv = sys.argv[1:]
source = next(a.split("file:", 1)[1] for a in argv if a.startswith("--auth-key=file:"))
key = open(source).read()
files = [str(p) for p in pathlib.Path(os.environ["MACHINE"]).rglob("*")
         if p.is_file() and key.strip().encode() in p.read_bytes()]
with open(os.environ["RECORD"], "a") as out:
    out.write(json.dumps({{"argv": argv, "key": key.strip(), "files": files}}) + "\\n")
print(os.environ["SAYS"], file=sys.stderr)
sys.exit(int(os.environ["EXIT_CODE"]))
"""

# What Tailscale says for each ending. The last quotes the key back.
ENDINGS = {
    "joined": (0, ""),
    "service stopped": (1, "failed to connect to local tailscaled"),
    "key refused": (1, "backend error: authkey expired"),
    "key refused and quoted": (1, f"backend error: invalid key: {KEY}"),
}


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class JoinTests(unittest.TestCase):
    def join(self, key, exit_code=0, says=""):
        """Returns ansible's exit code, all it printed at -vvv, what each tailscale call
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
            # How scripts/deploy.ts hands over the key.
            environment = {k: v for k, v in os.environ.items() if k != "TAILSCALE_AUTH_KEY"}
            if key is not None:
                environment["TAILSCALE_AUTH_KEY"] = key
            record = root / "record.jsonl"
            record.touch()
            result = subprocess.run(
                [ANSIBLE, "-vvv", "--inventory", "localhost,",
                 "--start-at-task", "Require the Tailscale auth key",
                 "--extra-vars", json.dumps({
                     "hostname": "tailscale", "subnetRoutes": "10.0.0.0/8,192.168.1.0/24",
                     "ansible_connection": "local", "ansible_become": False,
                     "ansible_python_interpreter": sys.executable}),
                 str(PLAY)],
                capture_output=True, text=True, stdin=subprocess.DEVNULL,
                env=dict(environment, PATH=f"{root / 'bin'}:{os.environ['PATH']}",
                         TMPDIR=str(machine), ANSIBLE_HOME=str(machine / "home"),
                         ANSIBLE_LOCAL_TEMP=str(machine / "local"),
                         ANSIBLE_REMOTE_TMP=str(machine / "remote"), ANSIBLE_GATHER_SUBSET="!all",
                         MACHINE=str(machine), RECORD=str(record), SAYS=says,
                         EXIT_CODE=str(exit_code)))
            left = [p.name for p in machine.rglob("*")
                    if p.is_file() and KEY.encode() in p.read_bytes()]
            calls = [json.loads(line) for line in record.read_text().splitlines()]
        return result.returncode, result.stdout + result.stderr, calls, left

    def test_the_key_reaches_tailscale_unseen_however_the_join_ends(self):
        # A key copied into 1Password can bring its line break along.
        for (ending, (exit_code, says)), key in itertools.product(ENDINGS.items(), (KEY, KEY + "\n")):
            with self.subTest(ending=ending, key=key):
                returncode, output, calls, left = self.join(key, exit_code, says)
                self.assertEqual(returncode == 0, ending == "joined", output)
                (call,) = calls
                self.assertEqual(call["key"], KEY)
                self.assertNotIn(KEY, " ".join(call["argv"]))
                self.assertEqual(call["files"], [])
                self.assertEqual(left, [])
                self.assertNotIn(KEY, output)

    def test_a_failed_join_gives_tailscales_reason_and_names_the_field(self):
        _, output, _, _ = self.join(KEY, *ENDINGS["key refused and quoted"])
        self.assertIn("backend error: invalid key: ***", output)
        self.assertIn("1Password field tailscale/auth-key", output)

    def test_without_a_key_the_play_stops_before_tailscale_and_names_the_field(self):
        for key in (None, "", " \n"):
            with self.subTest(key=key):
                returncode, output, calls, _ = self.join(key)
                self.assertNotEqual(returncode, 0)
                self.assertEqual(calls, [])
                self.assertIn("1Password field tailscale/auth-key is empty", output)

    def test_the_node_joins_as_an_exit_node_with_the_subnet_routes(self):
        _, _, (call,), _ = self.join(KEY)
        self.assertEqual(call["argv"], [
            "up", "--auth-key=file:/dev/stdin", "--hostname=tailscale", "--accept-dns=false",
            "--advertise-routes=10.0.0.0/8,192.168.1.0/24", "--advertise-exit-node"])


if __name__ == "__main__":
    unittest.main()
