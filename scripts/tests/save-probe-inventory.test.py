"""save-probe-inventory as Andrew runs it, against a stand-in op.

HOO-1144: "the probe inventory's source and private handoff": "The inventory never enters the repository or a
log", and no address of it may be printed or become an argument, where another program could read it.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "bin/save-probe-inventory"
INVENTORY = {"home_ranges": ["192.0.2.0/24"], "router_addresses": ["192.0.2.1"], "forwards": [],
             "targets": [{"kind": "home", "address": "192.0.2.77", "port": 22},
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
if words[:2] == ["item", "list"]:
    print(json.dumps([{"id": "one", "title": "windows-ci"}] if item else []))
elif words[:2] == ["item", "get"]:
    print(json.dumps(item))
''' % sys.executable


class SaveTest(unittest.TestCase):
    def setUp(self):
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
        done = subprocess.run([sys.executable, "-I", str(SCRIPT), str(path)], env=env, capture_output=True, text=True,
                              timeout=60)
        calls = (self.root / "calls").read_text().splitlines() if (self.root / "calls").exists() else []
        return done, [json.loads(line) for line in calls]

    def assert_private(self, done, calls):
        for address in ("192.0.2.77", "9.9.9.9"):
            self.assertNotIn(address, done.stdout + done.stderr)
            self.assertNotIn(address, json.dumps([call["words"] for call in calls]))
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
        self.assertEqual((done.returncode, calls), (1, []), done.stdout + done.stderr)
        self.assertIn("Nothing was saved.", done.stdout)
        self.assert_private(done, calls)


if __name__ == "__main__":
    unittest.main()
