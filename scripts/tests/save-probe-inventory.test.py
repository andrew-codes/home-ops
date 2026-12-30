"""save-probe-inventory as Andrew runs it, against a stand-in op.

HOO-1144: "the probe inventory's source and private handoff": "The inventory never enters the repository or a
log", and no address of it may be printed or become an argument, where another program could read it.
"""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
import leftovers

SCRIPT = ROOT / "scripts/bin/save-probe-inventory"
[CI_ADDRESS] = re.findall(r'address: "([0-9.]+)"', (ROOT / "resources/k8s-ci/scripts/vm.ts").read_text())
NODE_ADDRESS = "192.0.2.12"
INVENTORY = {"home_ranges": ["192.0.2.0/24", CI_ADDRESS + "/32"], "router_addresses": ["192.0.2.1"], "forwards": [],
             "targets": [{"kind": "home", "address": "192.0.2.77", "port": 22},
                         {"kind": "home", "address": NODE_ADDRESS, "port": 22},
                         {"kind": "home", "address": CI_ADDRESS, "port": 22},
                         {"kind": "router", "address": "192.0.2.1", "port": 443}],
             "public": {"address": "9.9.9.9", "port": 443}}

OP = r'''#!%s
import json, os, sys
root = os.environ["OP_STAND_IN"]
words = sys.argv[1:]
data = sys.stdin.read() if words[:2] in (["item", "create"], ["item", "edit"]) else ""
with open(root + "/calls", "a") as log:
    log.write(json.dumps({"words": words, "data": data, "token": os.environ.get("OP_SERVICE_ACCOUNT_TOKEN")}) + "\n")
item = json.load(open(root + "/item.json")) if os.path.exists(root + "/item.json") else None
if words[:2] == ["item", "get"] and words[2] != "node" and os.path.exists(root + "/garbled"):
    print("{")
elif words[:2] == ["item", "list"]:
    node = [{"id": "node", "title": "pve-node-2"}]
    print(json.dumps(node + ([{"id": "one", "title": "windows-ci"}] if item else [])))
elif words[:3] == ["item", "get", "node"]:
    print(json.dumps({"fields": [{"label": "host", "value": "%s"}]}))
elif words[:2] == ["item", "get"]:
    print(json.dumps(item))
elif data:
    json.dump(dict(json.loads(data), id="one"), open(root + "/item.json", "w"))
''' % (sys.executable, NODE_ADDRESS)


# Runs the script as python would, and logs every command it starts, the probe's too.
RECORD = """import json, runpy, sys
log, sys.argv = sys.argv[1], sys.argv[2:]
def record(event, args):
    if event == "subprocess.Popen":
        with open(log, "a") as file:
            file.write(json.dumps([str(word) for word in args[1]]) + "\\n")
sys.addaudithook(record)
runpy.run_path(sys.argv[0], run_name="__main__")
"""


class SaveTest(unittest.TestCase):
    def setUp(self):
        leftovers.begin()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "op").write_text(OP)
        (self.root / "op").chmod(0o755)

    def save(self, inventory, item=None):
        if item:
            (self.root / "item.json").write_text(json.dumps(item))
        path = self.root / "targets.json"
        path.write_text(json.dumps(inventory, indent=2))
        env = dict(os.environ, PATH="%s:%s" % (self.root, os.environ["PATH"]), OP_STAND_IN=str(self.root),
                   OP_SERVICE_ACCOUNT_TOKEN="ops_stand-in")
        done = subprocess.run([sys.executable, "-I", "-c", RECORD, str(self.root / "commands"), str(SCRIPT), str(path)],
                              env=env, capture_output=True, text=True, timeout=60)
        calls = (self.root / "calls").read_text().splitlines() if (self.root / "calls").exists() else []
        return done, [json.loads(line) for line in calls]

    def commands(self):
        return [json.loads(line) for line in (self.root / "commands").read_text().splitlines()]

    def assert_private(self, done, calls):
        # The probe's own command among them.
        self.assertTrue([words for words in self.commands() if "guest-targets" in words])
        for address in ("192.0.2.77", "9.9.9.9", NODE_ADDRESS, CI_ADDRESS):
            self.assertNotIn(address, done.stdout + done.stderr)
            self.assertNotIn(address, json.dumps(self.commands()))
        # Andrew's own session is used, never the service token of a job.
        self.assertLessEqual({call["token"] for call in calls}, {None})

    def saved(self, calls):
        [write] = [call for call in calls if call["data"]]
        [field] = [field for field in json.loads(write["data"])["fields"] if field["label"] == "probe-inventory"]
        self.assertEqual(field["type"], "CONCEALED")
        return write["words"][:3], json.loads(field["value"])

    def test_requested_a_new_list_is_saved_concealed_and_nowhere_else(self):
        done, calls = self.save(INVENTORY)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(self.saved(calls), (["item", "create", "--vault"], INVENTORY))
        self.assert_private(done, calls)

    def test_requested_a_later_list_replaces_it_and_keeps_the_other_fields(self):
        other = {"label": "note", "type": "STRING", "value": "kept"}
        done, calls = self.save(INVENTORY, {"id": "one", "fields": [
            other, {"label": "probe-inventory", "type": "CONCEALED", "value": "{}"}]})
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(self.saved(calls), (["item", "edit", "one"], INVENTORY))
        [write] = [call for call in calls if call["data"]]
        self.assertIn(other, json.loads(write["data"])["fields"])
        self.assert_private(done, calls)

    def test_requested_a_list_the_probe_refuses_is_not_saved(self):
        done, calls = self.save(dict(INVENTORY, router_addresses=[]))
        self.assert_refused(done, calls)

    # The review of HOO-1144 against HOO-795: the list "must ... include the CI and node targets".
    def test_requested_a_list_without_a_required_ssh_target_is_not_saved(self):
        for missing in (NODE_ADDRESS, CI_ADDRESS):
            targets = [target for target in INVENTORY["targets"] if target["address"] != missing]
            ranges = [value for value in INVENTORY["home_ranges"]
                      if missing != CI_ADDRESS or not value.startswith(CI_ADDRESS)]
            with self.subTest(missing=missing):
                done, calls = self.save(dict(INVENTORY, targets=targets, home_ranges=ranges))
                self.assert_refused(done, calls)
                self.assertIn("lacks a required SSH target", done.stdout)

    # HOO-1497: "Exit with an error unless the list was saved and read back equal." The write was sent, so the
    # answer may not say that nothing was saved.
    def test_a_save_that_cannot_be_read_back_is_unconfirmed(self):
        (self.root / "garbled").touch()
        done, calls = self.save(INVENTORY)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn("unconfirmed", done.stdout)
        self.assertNotIn("Nothing was saved", done.stdout)
        self.assertNotIn("Traceback", done.stderr)
        self.assert_private(done, calls)

    def assert_refused(self, done, calls):
        self.assertEqual((done.returncode, [call for call in calls if call["data"]]), (1, []),
                         done.stdout + done.stderr)
        self.assertIn("Nothing was saved.", done.stdout)
        self.assert_private(done, calls)


if __name__ == "__main__":
    unittest.main()
