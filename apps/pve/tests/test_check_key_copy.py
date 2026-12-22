"""Runs scripts/check-key-copy.py against stand-in ssh and op commands on PATH.

Intent: HOO-452 and HOO-508. The check must say MATCH only for a copy of the key in use, must
name an older or unrelated key rather than match it, and must never print key text. The
stand-ins answer from files in a temp directory, so no pve-next and no 1Password are reached.

Fixtures: the key is the upstream proxmox-backup test key (bytes 0..31); its fingerprint
0e:ab:d4:... is the one the upstream pbs-key-config test asserts. The other two keys are
disposable, and their fingerprints were worked out from the same published formula.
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

IN_USE = bytes(range(32))
IN_USE_FP = "0e:ab:d4:46:0b:6e:b9:ca:34:50:23:de:e2:b7:78:c7:90:e5:4a:16:83:b9:65:9c:0a:57:ae:19:90:90:15:9b"
OLDER = bytes(range(1, 33))
OLDER_FP = "8a:be:5c:66:9a:08:fd:ed:54:03:9a:88:73:89:2b:e4:9a:7c:bb:ee:42:49:76:2d:c4:4e:1c:2b:84:95:4a:87"
UNRELATED = bytes(range(2, 34))
UNRELATED_FP = "be:e9:c5:90:9e:9e:c5:42:3a:1a:d7:54:d4:8b:0c:02:78:46:a8:a1:42:2c:0a:3c:13:27:db:f7:13:ea:8c:af"

# The stand-in op: a Python program on PATH that reads its answers from the fake directory.
FAKE_OP = r"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(os.environ["FAKE_DIR"])
args = sys.argv[1:]
if args[:2] == ["item", "list"]:
    sys.stdout.write((root / "op_list.txt").read_text())
elif args[:2] == ["item", "get"]:
    sys.stdout.write((root / "items" / (args[2] + ".json")).read_text())
elif args[:2] == ["document", "get"]:
    sys.stdout.buffer.write((root / "docs" / (args[2] + ".bin")).read_bytes())
elif args[0] == "read":
    _vault, item, name = args[1][len("op://"):].split("/", 2)
    sys.stdout.buffer.write((root / "files" / (item + "__" + name)).read_bytes())
else:
    sys.exit(2)
"""

FAKE_SSH = r"""#!/bin/sh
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
        (self.dir / "bin").mkdir()
        (self.dir / "items").mkdir()
        (self.dir / "docs").mkdir()
        (self.dir / "files").mkdir()
        for name, body in [("op", FAKE_OP), ("ssh", FAKE_SSH)]:
            path = self.dir / "bin" / name
            path.write_text(body)
            path.chmod(0o755)
        self.items = []
        self.set_backups(encrypted=IN_USE_FP, key_fingerprint=IN_USE_FP)

    def set_backups(self, encrypted, key_fingerprint, older_guests=()):
        backups = [
            {
                "vmid": vmid,
                "encrypted": OLDER_FP if vmid in older_guests else encrypted,
                "ctime": 1767000000 + n,
            }
            for n, vmid in enumerate([9000, 20130, 20131, 30000])
        ]
        keyinfo = {"fingerprint": key_fingerprint} if key_fingerprint else {"missing": True}
        (self.dir / "ssh_out.txt").write_text(json.dumps(backups) + "\n\n" + json.dumps(keyinfo) + "\n")

    def add_document(self, item_id, title, content):
        (self.dir / "docs" / (item_id + ".bin")).write_bytes(content)
        self.items.append({"id": item_id, "title": title, "category": "DOCUMENT", "files": [], "fields": []})

    def add_login_with_file(self, item_id, title, name, content):
        (self.dir / "files" / (item_id + "__" + name)).write_bytes(content)
        self.items.append(
            {"id": item_id, "title": title, "category": "LOGIN", "files": [{"name": name}], "fields": []}
        )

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
        (self.dir / "op_list.txt").write_text(json.dumps([{"id": i["id"]} for i in self.items]))
        for item in self.items:
            (self.dir / "items" / (item["id"] + ".json")).write_text(json.dumps(item))
        env = dict(os.environ)
        env["PATH"] = str(self.dir / "bin") + os.pathsep + env["PATH"]
        env["FAKE_DIR"] = str(self.dir)
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "andrew@pve-next", "home-ops"],
            capture_output=True,
            env=env,
        )
        out = result.stdout.decode() + result.stderr.decode()
        # No key text may reach the output: neither the key file, nor its base64 data.
        self.assertNotIn(base64.b64encode(IN_USE).decode(), out)
        self.assertNotIn(base64.b64encode(OLDER).decode(), out)
        self.assertNotIn(base64.b64encode(UNRELATED).decode(), out)
        self.assertNotIn('"data"', out)
        return result.returncode, out

    def test_no_copy_in_vault_exits_1(self):
        self.add_login_with_file("g1", "Grafana", "grafana.txt", b"unrelated")
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("RESULT: no copy of the key in use is in home-ops.", out)

    def test_file_attached_to_pve_item_with_key_in_use_matches(self):
        self.add_login_with_file("p1", "pve-next", "pbs-nas.enc", key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("file pbs-nas.enc: MATCH", out)

    def test_document_with_older_key_is_named_not_matched(self):
        self.set_backups(encrypted=IN_USE_FP, key_fingerprint=IN_USE_FP, older_guests=(20130, 20131))
        self.add_document("d1", "pve-next VM backup encryption key", key_json(OLDER, OLDER_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("OLDER KEY ONLY", out)
        self.assertNotIn("RESULT: a copy that matches", out)

    def test_document_with_unrelated_key_is_no_match(self):
        self.add_document("d2", "pve-next VM backup encryption key", key_json(UNRELATED, UNRELATED_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("NO MATCH (fingerprint %s)" % UNRELATED_FP, out)

    def test_secure_note_with_key_pasted_in_matches(self):
        self.add_note_with_field("n1", "pve-next backup key", "notesPlain", key_json(IN_USE, IN_USE_FP).decode())
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("field notesPlain: MATCH", out)

    def test_cut_off_copy_is_damaged_not_matched(self):
        cut = base64.b64encode(IN_USE).decode()[:-6]
        self.add_document("d3", "pve-next VM backup encryption key", key_json(IN_USE, IN_USE_FP, data=cut))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("DAMAGED", out)

    def test_backups_unencrypted_without_key_file_exits_3(self):
        self.set_backups(encrypted=None, key_fingerprint=None)
        code, out = self.run_check()
        self.assertEqual(code, 3, out)
        self.assertIn("not encrypted", out)

    def test_unreadable_answer_from_op_stops_with_exit_4(self):
        self.items = []
        (self.dir / "op_list.txt").write_text("not json")
        env = dict(os.environ)
        env["PATH"] = str(self.dir / "bin") + os.pathsep + env["PATH"]
        env["FAKE_DIR"] = str(self.dir)
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "andrew@pve-next", "home-ops"],
            capture_output=True,
            env=env,
        )
        self.assertEqual(result.returncode, 4, result.stdout.decode())
        self.assertIn(b"STOPPED:", result.stdout)


if __name__ == "__main__":
    unittest.main()
