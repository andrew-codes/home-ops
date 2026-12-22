"""Runs scripts/check-key-copy.py against stand-in ssh and op commands on PATH.

Intent: HOO-452, HOO-508 and HOO-511. The check must say MATCH only for the named copy of the
configured key, read only the named document or file, reject a damaged file even when its key
bytes match, never print key material (also on an error path), and stop with fixed words.
The stand-ins answer from files in a temp directory, so no pve-next and no 1Password are reached.

Fixtures: the in-use key is the upstream proxmox-backup test key (bytes 0..31); its fingerprint
0e:ab:d4:... is the one the upstream pbs-key-config test asserts. The other two keys are
disposable, and their fingerprints are worked out from the same published formula.
"""

import base64
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = APP / "scripts" / "check-key-copy.py"
TITLE = "pve-next VM backup encryption key"

IN_USE = bytes(range(32))
IN_USE_FP = "0e:ab:d4:46:0b:6e:b9:ca:34:50:23:de:e2:b7:78:c7:90:e5:4a:16:83:b9:65:9c:0a:57:ae:19:90:90:15:9b"
OLDER = bytes(range(1, 33))
OLDER_FP = "8a:be:5c:66:9a:08:fd:ed:54:03:9a:88:73:89:2b:e4:9a:7c:bb:ee:42:49:76:2d:c4:4e:1c:2b:84:95:4a:87"
UNRELATED = bytes(range(2, 34))

# Stand-in op: answers from the fake directory; op_fail makes it fail with its own stderr.
FAKE_OP = r"""#!/usr/bin/env python3
import os, sys
from pathlib import Path
root = Path(os.environ["FAKE_DIR"])
args = sys.argv[1:]
if args[:2] == ["item", "list"]:
    sys.stdout.write((root / "op_list.json").read_text())
elif (root / "op_fail").exists():
    sys.stderr.write((root / "op_fail").read_text())
    sys.exit(1)
elif args[:2] == ["item", "get"]:
    sys.stdout.write((root / "items" / (args[2] + ".json")).read_text())
elif args[:2] == ["document", "get"]:
    sys.stdout.buffer.write((root / "docs" / (args[2] + ".bin")).read_bytes())
elif args[0] == "read":
    item, name = args[1][len("op://"):].split("/", 2)[1:]
    sys.stdout.buffer.write((root / "files" / (item + "__" + name)).read_bytes())
else:
    sys.exit(2)
"""

# Stand-in ssh: prints the canned answer, or fails with its own stderr when ssh_fail exists.
FAKE_SSH = r"""#!/bin/sh
if [ -e "$FAKE_DIR/ssh_fail" ]; then cat "$FAKE_DIR/ssh_fail" >&2; exit 255; fi
cat "$FAKE_DIR/ssh_out.txt"
"""


def key_json(raw, fingerprint, data=None):
    """A key file as proxmox-backup-client writes it, with the data read from `raw`."""
    return json.dumps(
        {
            "kdf": None,
            "created": 1767000000,
            "modified": 1767000000,
            "data": data or base64.b64encode(raw).decode(),
            "fingerprint": fingerprint,
        }
    ).encode()


class CheckKeyCopy(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix="check-key-copy-"))
        self.addCleanup(shutil.rmtree, self.dir, True)
        for sub in ["bin", "items", "docs", "files"]:
            (self.dir / sub).mkdir()
        for name, body in [("op", FAKE_OP), ("ssh", FAKE_SSH)]:
            path = self.dir / "bin" / name
            path.write_text(body)
            path.chmod(0o755)
        self.items = []
        self.set_backups(encrypted=IN_USE_FP, configured=IN_USE_FP)

    def set_backups(self, encrypted, configured, older_guests=()):
        backups = [
            {
                "vmid": vmid,
                "encrypted": OLDER_FP if vmid in older_guests else encrypted,
                "ctime": 1767000000 + n,
            }
            for n, vmid in enumerate([9000, 20130, 20131, 30000])
        ]
        keyinfo = {"fingerprint": configured} if configured else {"missing": True}
        split = "---KEY---"
        text = json.dumps(backups) + "\n" + split + "\n" + json.dumps(keyinfo) + "\n"
        (self.dir / "ssh_out.txt").write_text(text)

    def add_document(self, item_id, title, content):
        (self.dir / "docs" / (item_id + ".bin")).write_bytes(content)
        self.items.append({"id": item_id, "title": title, "category": "DOCUMENT", "files": []})

    def add_login_with_file(self, item_id, title, name, content):
        (self.dir / "files" / (item_id + "__" + name)).write_bytes(content)
        self.items.append({"id": item_id, "title": title, "category": "LOGIN", "files": [{"name": name}]})

    def add_note_with_field(self, item_id, title, label, value):
        self.items.append(
            {
                "id": item_id,
                "title": title,
                "category": "SECURE_NOTE",
                "files": [],
                "fields": [{"label": label, "purpose": "NOTES", "value": value}],
            }
        )

    def run_check(self):
        (self.dir / "op_list.json").write_text(
            json.dumps([{"id": i["id"], "title": i["title"]} for i in self.items])
        )
        for item in self.items:
            (self.dir / "items" / (item["id"] + ".json")).write_text(json.dumps(item))
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertNoKeyMaterial(out)
        return result.returncode, out

    def run_script(self):
        env = dict(os.environ)
        env["PATH"] = str(self.dir / "bin") + os.pathsep + env["PATH"]
        env["FAKE_DIR"] = str(self.dir)
        return subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "andrew@pve-next", "home-ops"],
            capture_output=True,
            env=env,
        )

    def assertNoKeyMaterial(self, out):
        for raw in [IN_USE, OLDER, UNRELATED]:
            self.assertNotIn(base64.b64encode(raw).decode(), out)
        self.assertNotIn('"data"', out)

    def test_no_copy_in_vault_exits_1(self):
        self.add_login_with_file("g1", "Grafana", "grafana.txt", b"unrelated")
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("RESULT: no copy of the configured key is in home-ops.", out)

    def test_named_file_with_configured_key_matches(self):
        self.add_login_with_file("p1", TITLE, "pbs-nas.enc", key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("file pbs-nas.enc: MATCH", out)

    def test_only_the_named_document_and_file_are_read(self):
        # Same key in three places the check must not read: another file name on the named item,
        # a note field, and a document under another title.
        self.add_login_with_file("p2", TITLE, "other.enc", key_json(IN_USE, IN_USE_FP))
        self.add_note_with_field("n2", TITLE, "notesPlain", key_json(IN_USE, IN_USE_FP).decode())
        self.add_document("d9", "Grafana", key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertNotIn("MATCH", out.replace("NO MATCH", ""))
        self.assertNotIn("other.enc", out)
        self.assertNotIn("notesPlain", out)

    def test_document_with_older_key_is_named_not_matched(self):
        self.set_backups(encrypted=IN_USE_FP, configured=IN_USE_FP, older_guests=(20130, 20131))
        self.add_document("d1", TITLE, key_json(OLDER, OLDER_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("document: OLDER KEY ONLY (opens backups of guests 20130, 20131)", out)

    def test_document_with_unrelated_key_is_no_match(self):
        self.add_document("d2", TITLE, key_json(UNRELATED, None))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("document: NO MATCH", out)

    def test_damaged_file_is_rejected_even_when_key_bytes_match(self):
        # The key bytes are right, but the file has text after the key config.
        self.add_document("d3", TITLE, key_json(IN_USE, IN_USE_FP) + b"\n{}\n")
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("document: DAMAGED", out)
        self.assertNotIn("RESULT: a copy that matches", out)

    def test_wrong_stored_fingerprint_is_damaged_even_when_key_bytes_match(self):
        self.add_document("d4", TITLE, key_json(IN_USE, OLDER_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("document: DAMAGED", out)

    def test_cut_off_copy_is_damaged_not_matched(self):
        cut = base64.b64encode(IN_USE).decode()[:-6]
        self.add_document("d5", TITLE, key_json(IN_USE, IN_USE_FP, data=cut))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("document: DAMAGED", out)

    def test_missing_configured_key_exits_3(self):
        self.set_backups(encrypted=None, configured=None)
        code, out = self.run_check()
        self.assertEqual(code, 3, out)
        self.assertIn("Configured key file", out)
        self.assertIn("missing", out)

    def test_unreadable_answer_from_op_stops_with_exit_4(self):
        (self.dir / "op_list.json").write_text("not json")
        result = self.run_script()
        self.assertEqual(result.returncode, 4, result.stdout.decode())
        self.assertIn(b"STOPPED: the vault listing did not answer with JSON.", result.stdout)

    def test_no_key_material_escapes_when_op_fails(self):
        # op fails with its own message, which carries key text; the check must not repeat it.
        leak = "error: " + base64.b64encode(IN_USE).decode() + " " + key_json(IN_USE, IN_USE_FP).decode()
        self.add_login_with_file("p3", TITLE, "pbs-nas.enc", key_json(IN_USE, IN_USE_FP))
        (self.dir / "op_list.json").write_text(json.dumps([{"id": "p3", "title": TITLE}]))
        (self.dir / "items" / "p3.json").write_text("{}")
        (self.dir / "op_fail").write_text(leak)
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertEqual(result.returncode, 4, out)
        self.assertIn("STOPPED: an item read failed with status 1.", out)
        self.assertNotIn("error:", out)
        self.assertNoKeyMaterial(out)

    def test_no_key_material_escapes_when_ssh_fails(self):
        (self.dir / "ssh_fail").write_text("denied for " + base64.b64encode(IN_USE).decode())
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertEqual(result.returncode, 4, out)
        self.assertIn("STOPPED: the ssh login to pve-next failed with status 255.", out)
        self.assertNoKeyMaterial(out)


if __name__ == "__main__":
    unittest.main()
