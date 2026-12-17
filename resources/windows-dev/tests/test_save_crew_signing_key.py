"""Checks of scripts/save-crew-signing-key.sh against stand-ins for `op` and `ssh`, with a
throwaway key. No host contact.

The user's ask these hold: the captain saves the key that is on windows-dev into the
1Password item with one command that shows it on no screen or command line, never saves
an empty or broken field into the item that also holds the deploy password, and leaves one
field however often it runs.
"""

import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = APP / "scripts" / "save-crew-signing-key.sh"
TOOLS = all(shutil.which(t) for t in ("bash", "jq", "ssh-keygen"))

OP = r"""#!/bin/bash
echo "op $*" >> "$KS/argv.log"
case "$1 $2" in
  "read op://home-ops/windows-dev/ip") echo 10.2.0.181;;
  "read op://home-ops/windows-dev/username") echo dev;;
  "read op://home-ops/windows-dev/crew-signing-key") jq -j '.fields[] | select(.label=="crew-signing-key") | .value' "$KS/item.json";;
  "item get") cat "$KS/item.json";;
  "item edit") cat > "$KS/item.tmp" && mv "$KS/item.tmp" "$KS/item.json";;
esac
"""
SSH = r"""#!/bin/bash
echo "ssh $*" >> "$KS/argv.log"
[ -f "$KS/ssh-fails" ] && { echo "ssh: connect timed out" >&2; exit 255; }
cat "$KS/remote-file"
"""


@unittest.skipUnless(TOOLS, "bash, jq and ssh-keygen are needed")
class SaveKeyTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = pathlib.Path(self._tmp.name)
        (self.tmp / "bin").mkdir()
        for name, body in (("op", OP), ("ssh", SSH)):
            (self.tmp / "bin" / name).write_text(body)
            (self.tmp / "bin" / name).chmod(0o755)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "", "-f", str(self.tmp / "k")], check=True)
        self.key = (self.tmp / "k").read_text()
        (self.tmp / "remote-file").write_text(self.key)
        self.write_item([{"label": "password", "type": "CONCEALED", "value": "deploy-pw"}])

    def write_item(self, fields):
        (self.tmp / "item.json").write_text(json.dumps({"title": "windows-dev", "fields": fields}))

    def item_fields(self):
        return json.loads((self.tmp / "item.json").read_text())["fields"]

    def run_script(self):
        env = {**os.environ, "KS": str(self.tmp), "PATH": f"{self.tmp / 'bin'}:{os.environ['PATH']}"}
        return subprocess.run(["bash", str(SCRIPT)], env=env, capture_output=True, text=True,
                              stdin=subprocess.DEVNULL, timeout=60)

    def test_saves_the_key_hides_it_and_prints_its_fingerprint(self):
        done = self.run_script()
        self.assertEqual(done.returncode, 0, done.stderr)
        saved = [f for f in self.item_fields() if f["label"] == "crew-signing-key"]
        self.assertEqual([f["value"].strip() for f in saved], [self.key.strip()])
        self.assertEqual(saved[0]["type"], "CONCEALED")
        self.assertIn("deploy-pw", json.dumps(self.item_fields()))
        fingerprint = subprocess.run(["ssh-keygen", "-lf", str(self.tmp / "k")], capture_output=True, text=True).stdout.split()[1]
        self.assertIn(fingerprint, done.stdout)
        body = self.key.splitlines()[1]
        self.assertNotIn(body, done.stdout + done.stderr)
        self.assertNotIn(body, (self.tmp / "argv.log").read_text())

    def test_a_second_run_leaves_one_field(self):
        self.run_script()
        done = self.run_script()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual([f["label"] for f in self.item_fields()].count("crew-signing-key"), 1)

    def test_a_failed_ssh_saves_nothing(self):
        (self.tmp / "ssh-fails").write_text("")
        before = (self.tmp / "item.json").read_text()
        done = self.run_script()
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual((self.tmp / "item.json").read_text(), before)

    def test_text_that_is_not_an_openssh_key_saves_nothing(self):
        before = (self.tmp / "item.json").read_text()
        for text in ("", "Get-Content : Cannot find path\n", self.key.replace("PRIVATE KEY-----\n", "PRIVATE KEY-----\n!!!", 1)):
            (self.tmp / "remote-file").write_text(text)
            done = self.run_script()
            self.assertNotEqual(done.returncode, 0, text)
            self.assertEqual((self.tmp / "item.json").read_text(), before, text)


if __name__ == "__main__":
    unittest.main()
