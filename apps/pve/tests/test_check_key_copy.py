"""Runs scripts/check-key-copy.py against stand-in ssh and op commands on PATH.

Intent: HOO-452, HOO-508, HOO-511. The check must say MATCH only for the one Document titled as the
copy that holds a file named pbs-nas.enc, and only when that key matches the configured key and
carries both Proxmox dates as RFC 3339 strings. It must stop when two items carry the title, read
nothing else, print no item IDs or unvalidated values, keep a backup-inventory outage apart from the
comparison, report exit 3 for a missing configured key whatever the backups report, and never print
key material, also on an error path. The stand-ins answer from files in a temp directory, so no
pve-next and no 1Password are reached.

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
FILE_NAME = "pbs-nas.enc"
CREATED = "2026-01-05T09:30:00Z"

IN_USE = bytes(range(32))
IN_USE_FP = "0e:ab:d4:46:0b:6e:b9:ca:34:50:23:de:e2:b7:78:c7:90:e5:4a:16:83:b9:65:9c:0a:57:ae:19:90:90:15:9b"
OLDER = bytes(range(1, 33))
OLDER_FP = "8a:be:5c:66:9a:08:fd:ed:54:03:9a:88:73:89:2b:e4:9a:7c:bb:ee:42:49:76:2d:c4:4e:1c:2b:84:95:4a:87"
UNRELATED = bytes(range(2, 34))

# Stand-in op: a listing of titled items; item and document reads answer by title. op_fail makes
# every read after the listing fail with its own stderr.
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
else:
    sys.exit(2)
"""

# Stand-in ssh: prints the canned answer, or fails with its own stderr when ssh_fail exists.
FAKE_SSH = r"""#!/bin/sh
if [ -e "$FAKE_DIR/ssh_fail" ]; then cat "$FAKE_DIR/ssh_fail" >&2; exit 255; fi
cat "$FAKE_DIR/ssh_out.txt"
"""

# A 26-character item ID, the shape 1Password gives; tests check it never reaches the output.
ID_COPY = "kx3m7q2vb9ncz4l8wf5ht6rje1"
ID_OTHER = "ab12cd34ef56gh78ij90kl12mn"


def key_json(raw, fingerprint, data=None, created=CREATED, modified=CREATED):
    """A key file as proxmox-backup-client writes it, with the data read from `raw`."""
    config = {"kdf": None, "data": data or base64.b64encode(raw).decode(), "created": created}
    if modified is not None:
        config["modified"] = modified
    if fingerprint is not None:
        config["fingerprint"] = fingerprint
    return json.dumps(config).encode()


class CheckKeyCopy(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix="check-key-copy-"))
        self.addCleanup(shutil.rmtree, self.dir, True)
        for sub in ["bin", "items", "docs"]:
            (self.dir / sub).mkdir()
        for name, body in [("op", FAKE_OP), ("ssh", FAKE_SSH)]:
            path = self.dir / "bin" / name
            path.write_text(body)
            path.chmod(0o755)
        self.listing = []
        self.set_backups(encrypted=IN_USE_FP, configured=IN_USE_FP)

    def set_backups(self, encrypted, configured, older_guests=(), inventory_text=None, keyinfo_text=None):
        """Canned ssh answer: the backup inventory section, then the key file section."""
        if inventory_text is None:
            backups = [
                {"vmid": vmid, "encrypted": OLDER_FP if vmid in older_guests else encrypted}
                for vmid in [9000, 20130, 20131, 30000]
            ]
            for backup in backups:
                if backup["encrypted"] is None:
                    del backup["encrypted"]
            inventory_text = json.dumps(backups)
        if keyinfo_text is None:
            keyinfo_text = json.dumps({"fingerprint": configured} if configured else {"missing": True})
        text = "---INVENTORY---\n" + inventory_text + "\n---KEY---\n" + keyinfo_text + "\n"
        (self.dir / "ssh_out.txt").write_text(text)

    def titled(self, item_id, title, category="DOCUMENT", files=(FILE_NAME,), content=None):
        """Adds one item to the vault listing. A reading of its title answers with the given item."""
        self.listing.append({"id": item_id, "title": title})
        item = {"id": item_id, "title": title, "category": category, "files": [{"name": n} for n in files]}
        (self.dir / "items" / (title + ".json")).write_text(json.dumps(item))
        if content is not None:
            (self.dir / "docs" / (title + ".bin")).write_bytes(content)

    def other_item(self, item_id, title, content=None):
        """An item under another title, which the check must not read."""
        self.titled(item_id, title, content=content)

    def run_check(self):
        (self.dir / "op_list.json").write_text(json.dumps(self.listing))
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertNoKeyMaterial(out)
        self.assertNotIn(ID_COPY, out)
        self.assertNotIn(ID_OTHER, out)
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
        self.other_item(ID_OTHER, "Grafana")
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("RESULT: no copy of the configured key is in home-ops.", out)

    def test_named_document_with_configured_key_matches(self):
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Named Document, file pbs-nas.enc: MATCH", out)

    def test_date_with_an_offset_is_accepted(self):
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP, created="2026-06-01T09:30:00+02:00"))
        code, out = self.run_check()
        self.assertEqual(code, 0, out)

    def test_titled_login_with_the_file_is_not_a_copy(self):
        self.titled(ID_COPY, TITLE, category="LOGIN", files=(FILE_NAME,))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("not a Document holding pbs-nas.enc, so it is not checked", out)

    def test_document_without_the_named_file_is_not_checked(self):
        self.titled(ID_COPY, TITLE, files=("other.enc",), content=key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("not a Document holding pbs-nas.enc, so it is not checked", out)
        self.assertNotIn("MATCH", out.replace("NO MATCH", ""))

    def test_two_items_with_the_copy_title_stop_the_check(self):
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP))
        self.titled(ID_OTHER, TITLE, content=key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 4, out)
        self.assertIn("STOPPED: more than one item has the copy's title, so none is checked; leave one.", out)
        self.assertNotIn("MATCH", out)

    def test_only_the_named_document_is_read(self):
        # The same key in two places the check must not read: a document under another title and a
        # note field on an item with the copy's title.
        self.other_item(ID_OTHER, "Grafana", content=key_json(IN_USE, IN_USE_FP))
        self.listing.append({"id": ID_COPY, "title": TITLE})
        (self.dir / "items" / (TITLE + ".json")).write_text(json.dumps({
            "id": ID_COPY, "title": TITLE, "category": "SECURE_NOTE", "files": [],
            "fields": [{"label": "notesPlain", "purpose": "NOTES", "value": key_json(IN_USE, IN_USE_FP).decode()}],
        }))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertNotIn("MATCH", out.replace("NO MATCH", ""))
        self.assertNotIn("notesPlain", out)

    def test_document_with_older_key_is_named_not_matched(self):
        self.set_backups(encrypted=IN_USE_FP, configured=IN_USE_FP, older_guests=(20130, 20131))
        self.titled(ID_COPY, TITLE, content=key_json(OLDER, OLDER_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named Document, file pbs-nas.enc: OLDER KEY ONLY (opens backups of guests 20130, 20131)", out)

    def test_document_with_unrelated_key_is_no_match(self):
        self.titled(ID_COPY, TITLE, content=key_json(UNRELATED, None))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named Document, file pbs-nas.enc: NO MATCH", out)

    def test_damaged_file_is_rejected_even_when_key_bytes_match(self):
        # The key bytes are right, but the file has text after the key config.
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP) + b"\n{}\n")
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named Document, file pbs-nas.enc: DAMAGED", out)
        self.assertNotIn("a copy that matches", out)

    def test_wrong_stored_fingerprint_is_damaged_even_when_key_bytes_match(self):
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, OLDER_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named Document, file pbs-nas.enc: DAMAGED", out)

    def test_dates_that_are_not_proxmox_rfc3339_strings_are_not_reported_as_a_match(self):
        bad_dates = [
            ("created", 0),
            ("created", 1767000000),
            ("created", "2026-12-22"),
            ("created", "2026-02-30T00:00:00Z"),
            ("created", "2100-01-01T00:00:00Z"),
            ("created", True),
            ("modified", None),
            ("modified", "not a date"),
        ]
        for field, value in bad_dates:
            with self.subTest(field=field, value=value):
                self.listing = []
                kwargs = {"created": CREATED, "modified": CREATED}
                kwargs[field] = value
                self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP, **kwargs))
                code, out = self.run_check()
                self.assertEqual(code, 1, out)
                self.assertIn("Named Document, file pbs-nas.enc: DAMAGED", out)
                self.assertNotIn("a copy that matches", out)

    def test_missing_modified_date_is_damaged(self):
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP, modified=None))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named Document, file pbs-nas.enc: DAMAGED", out)

    def test_cut_off_copy_is_damaged_not_matched(self):
        cut = base64.b64encode(IN_USE).decode()[:-6]
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP, data=cut))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named Document, file pbs-nas.enc: DAMAGED", out)

    def test_encrypted_backups_without_configured_key_exit_3_and_are_not_called_unencrypted(self):
        self.set_backups(encrypted=IN_USE_FP, configured=None)
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 3, out)
        self.assertIn("Configured key file", out)
        self.assertIn("missing", out)
        self.assertIn("Backups that report key %s: guests 9000, 20130, 20131, 30000." % IN_USE_FP, out)
        self.assertNotIn("not encrypted", out)
        self.assertNotIn("MATCH", out)

    def test_unencrypted_backups_without_configured_key_exit_3(self):
        self.set_backups(encrypted=None, configured=None)
        code, out = self.run_check()
        self.assertEqual(code, 3, out)
        self.assertIn("Backups that are not encrypted: guests 9000, 20130, 20131, 30000.", out)

    def test_inventory_outage_does_not_stop_the_comparison(self):
        self.set_backups(encrypted=None, configured=IN_USE_FP, inventory_text="INVENTORY-FAILED")
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Backup inventory: unavailable", out)
        self.assertIn("Named Document, file pbs-nas.enc: MATCH", out)

    def test_invalid_backup_fingerprint_is_not_printed_and_does_not_stop_the_comparison(self):
        bogus = "bogus<script>x"
        inventory = json.dumps([{"vmid": 9000, "encrypted": bogus}])
        self.set_backups(encrypted=None, configured=IN_USE_FP, inventory_text=inventory)
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP))
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Backup inventory: unavailable", out)
        self.assertNotIn(bogus, out)

    def test_invalid_configured_fingerprint_stops_and_is_not_printed(self):
        bogus = "not-a-fingerprint<b>"
        self.set_backups(encrypted=None, configured=None, keyinfo_text=json.dumps({"fingerprint": bogus}))
        code, out = self.run_check()
        self.assertEqual(code, 4, out)
        self.assertIn("STOPPED: the key file query gave no valid fingerprint.", out)
        self.assertNotIn(bogus, out)

    def test_unreadable_answer_from_op_stops_with_exit_4(self):
        (self.dir / "op_list.json").write_text("not json")
        result = self.run_script()
        self.assertEqual(result.returncode, 4, result.stdout.decode())
        self.assertIn(b"STOPPED: the vault listing did not answer with JSON.", result.stdout)

    def test_no_key_material_or_item_id_escapes_from_a_malformed_successful_answer(self):
        # op answers successfully, but the listing's ID carries key text and the item names its
        # file with a non-string. Nothing from that answer may reach the output.
        leak = base64.b64encode(IN_USE).decode()
        self.listing.append({"id": leak, "title": TITLE})
        (self.dir / "items" / (TITLE + ".json")).write_text(json.dumps(
            {"id": leak, "title": TITLE, "category": "DOCUMENT", "files": [{"name": {"leak": leak}}]}
        ))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertNotIn(leak, out)

    def test_no_key_material_escapes_when_op_fails(self):
        # op fails with its own message, which carries key text; the check must not repeat it.
        leak = "error: " + base64.b64encode(IN_USE).decode() + " " + key_json(IN_USE, IN_USE_FP).decode()
        self.titled(ID_COPY, TITLE, content=key_json(IN_USE, IN_USE_FP))
        (self.dir / "op_list.json").write_text(json.dumps(self.listing))
        (self.dir / "op_fail").write_text(leak)
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertEqual(result.returncode, 4, out)
        self.assertIn("STOPPED: the item read failed with status 1.", out)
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
