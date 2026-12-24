"""Runs scripts/check-key-copy.py against stand-in ssh and op commands on PATH.

Intent: HOO-452, HOO-508, HOO-511. The check must say MATCH only when the file named pbs-nas.enc
on the one Document titled as the copy is byte for byte the configured key file on pve-next, and
that file is a valid key with Proxmox-format dates. It must read that named file, not the Document's
primary payload; must not trust a stored fingerprint in place of the configured file's bytes; must
stop on two items with the copy's title; must print no item IDs or key text; must keep a backup
inventory outage apart from the comparison; and must report exit 3 for a missing configured key
whatever the backups report. The stand-ins answer from files in a temp directory, so no pve-next
and no 1Password are reached.

Fixtures: the in-use key is the upstream proxmox-backup test key (bytes 0..31); its fingerprint
0e:ab:d4:... is the one the upstream pbs-key-config test asserts. The other two keys are
disposable, and their fingerprints are worked out from the same published formula.
"""

import base64
import hashlib
import json
import os
import pathlib
import random
import shutil
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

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

# Stand-in op: a listing of titled items. Item reads answer by title; the named file is read by its
# reference op://vault/title/file, and the Document's primary payload by document get.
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
    # Like op, add a newline unless --no-newline is given: a read without the flag is not byte-exact.
    vault, item, name = args[-1][len("op://"):].split("/", 2)
    body = (root / "files" / (item + "__" + name)).read_bytes()
    sys.stdout.buffer.write(body if "--no-newline" in args else body + b"\n")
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


# The configured key file on pve-next, and the copy that is byte for byte the same file.
CONFIGURED = key_json(IN_USE, IN_USE_FP)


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
        self.listing = []
        self.set_backups(encrypted=IN_USE_FP, configured=CONFIGURED)

    def set_backups(self, encrypted, configured, older_guests=(), inventory_text=None):
        """Canned ssh answer: the backup inventory section, then the digest of the configured file."""
        if inventory_text is None:
            backups = [
                {"vmid": vmid, "encrypted": OLDER_FP if vmid in older_guests else encrypted}
                for vmid in [9000, 20130, 20131, 30000]
            ]
            for backup in backups:
                if backup["encrypted"] is None:
                    del backup["encrypted"]
            inventory_text = json.dumps(backups)
        if configured is None:
            key_text = "MISSING"
        else:
            key_text = hashlib.sha256(configured).hexdigest() + "  /etc/pve/priv/storage/pbs-nas.enc"
        text = "---INVENTORY---\n" + inventory_text + "\n---KEY---\n" + key_text + "\n"
        (self.dir / "ssh_out.txt").write_text(text)

    def titled(self, item_id, title, category="DOCUMENT", files=(FILE_NAME,), primary=None, named=None):
        """Adds one item to the vault listing. `primary` is the Document's own payload, `named` the file pbs-nas.enc."""
        self.listing.append({"id": item_id, "title": title})
        item = {"id": item_id, "title": title, "category": category, "files": [{"name": n} for n in files]}
        (self.dir / "items" / (title + ".json")).write_text(json.dumps(item))
        if primary is not None:
            (self.dir / "docs" / (title + ".bin")).write_bytes(primary)
        if named is not None:
            (self.dir / "files" / (title + "__" + FILE_NAME)).write_bytes(named)

    def other_item(self, item_id, title, content=None):
        """An item under another title, which the check must not read."""
        self.titled(item_id, title, primary=content, named=content)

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
        self.assertIn("RESULT: no copy of the configured key file is in home-ops.", out)

    def test_named_file_byte_for_byte_the_configured_file_matches(self):
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Named file pbs-nas.enc: MATCH", out)
        self.assertIn("does not show that every old backup opens", out)

    def test_the_named_file_is_read_not_the_documents_primary_payload(self):
        # The Document's own payload holds the configured key; the file named pbs-nas.enc holds an older key.
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=key_json(OLDER, OLDER_FP))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertNotIn("MATCH", out.replace("NOT THE CONFIGURED FILE", ""))

    def test_a_valid_copy_with_different_bytes_from_the_configured_file_is_not_a_match(self):
        # Same key and same stored fingerprint, but a different modified date, so different bytes.
        other = key_json(IN_USE, IN_USE_FP, modified="2026-02-01T00:00:00Z")
        self.titled(ID_COPY, TITLE, primary=other, named=other)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: NOT THE CONFIGURED FILE", out)

    def test_a_configured_file_with_a_stored_fingerprint_that_matches_but_other_bytes_is_not_a_match(self):
        # The copy is valid, and its stored fingerprint matches the key, but the configured file is other bytes.
        configured_other = key_json(IN_USE, IN_USE_FP, created="2026-03-03T03:03:03Z")
        self.set_backups(encrypted=IN_USE_FP, configured=configured_other)
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertNotIn("MATCH", out.replace("NOT THE CONFIGURED FILE", "").replace("NO MATCH", ""))

    def test_titled_login_with_the_file_is_not_a_copy(self):
        self.titled(ID_COPY, TITLE, category="LOGIN", named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("not a Document holding pbs-nas.enc, so it is not checked", out)

    def test_document_without_the_named_file_is_not_checked(self):
        self.titled(ID_COPY, TITLE, files=("other.enc",), primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("not a Document holding pbs-nas.enc, so it is not checked", out)
        self.assertNotIn("MATCH", out.replace("NO MATCH", ""))

    def test_two_items_with_the_copy_title_stop_the_check(self):
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        self.titled(ID_OTHER, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 4, out)
        self.assertIn("STOPPED: more than one item has the copy's title, so none is checked; leave one.", out)
        self.assertNotIn("MATCH", out)

    def test_only_the_named_file_is_read(self):
        # The same key in a document under another title, and in a note field on the copy's title.
        self.other_item(ID_OTHER, "Grafana", content=CONFIGURED)
        self.listing.append({"id": ID_COPY, "title": TITLE})
        (self.dir / "items" / (TITLE + ".json")).write_text(json.dumps({
            "id": ID_COPY, "title": TITLE, "category": "SECURE_NOTE", "files": [],
            "fields": [{"label": "notesPlain", "purpose": "NOTES", "value": CONFIGURED.decode()}],
        }))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertNotIn("MATCH", out.replace("NO MATCH", "").replace("NOT THE CONFIGURED FILE", ""))
        self.assertNotIn("notesPlain", out)

    def test_document_with_older_key_is_named_not_matched(self):
        self.set_backups(encrypted=IN_USE_FP, configured=CONFIGURED, older_guests=(20130, 20131))
        older = key_json(OLDER, OLDER_FP)
        self.titled(ID_COPY, TITLE, primary=older, named=older)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: NOT THE CONFIGURED FILE (its key is one the backups report, for guests 20130, 20131)", out)

    def test_document_with_unrelated_key_is_no_match(self):
        unrelated = key_json(UNRELATED, None)
        self.titled(ID_COPY, TITLE, primary=unrelated, named=unrelated)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: NOT THE CONFIGURED FILE", out)

    def test_damaged_file_is_rejected_even_when_key_bytes_match(self):
        # The key bytes are right, but the file has text after the key config.
        damaged = CONFIGURED + b"\n{}\n"
        self.set_backups(encrypted=IN_USE_FP, configured=damaged)
        self.titled(ID_COPY, TITLE, primary=damaged, named=damaged)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: DAMAGED", out)
        self.assertNotIn("is byte for byte", out)

    def test_wrong_stored_fingerprint_is_damaged_even_when_key_bytes_match(self):
        bad = key_json(IN_USE, OLDER_FP)
        self.set_backups(encrypted=IN_USE_FP, configured=bad)
        self.titled(ID_COPY, TITLE, primary=bad, named=bad)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: DAMAGED", out)

    def test_dates_that_the_proxmox_loader_rejects_are_not_a_match(self):
        bad_dates = [
            ("created", 0),
            ("created", 1767000000),
            ("created", "2026-12-22"),
            ("created", "2026-01-05T09:30:00"),
            ("created", "2026-01-05 09:30:00Z"),
            ("created", "2026-01-05T09:30:00.5Z"),
            ("created", "2026-01-05T09:30:00z"),
            ("created", "2026-02-30T00:00:00Z"),
            ("created", "2026-01-05T09:30:00+99:00"),
            ("created", "2026-01-05T09:30:00+02:60"),
            ("created", "2100-01-01T00:00:00Z"),
            ("created", True),
            ("modified", None),
            ("modified", "not a date"),
            ("modified", "2026-01-05T09:30:00.123+01:00"),
        ]
        for field, value in bad_dates:
            with self.subTest(field=field, value=value):
                self.listing = []
                kwargs = {"created": CREATED, "modified": CREATED}
                kwargs[field] = value
                copy = key_json(IN_USE, IN_USE_FP, **kwargs)
                self.set_backups(encrypted=IN_USE_FP, configured=copy)
                self.titled(ID_COPY, TITLE, primary=copy, named=copy)
                code, out = self.run_check()
                self.assertEqual(code, 1, out)
                self.assertIn("Named file pbs-nas.enc: DAMAGED", out)
                self.assertNotIn("is byte for byte", out)

    def test_dates_the_loader_accepts_are_a_match(self):
        for value in ["2026-06-01T09:30:00+02:00", "2026-06-01T09:30:00-23:59", "2026-06-01T09:30:00Z"]:
            with self.subTest(value=value):
                self.listing = []
                copy = key_json(IN_USE, IN_USE_FP, created=value, modified=value)
                self.set_backups(encrypted=IN_USE_FP, configured=copy)
                self.titled(ID_COPY, TITLE, primary=copy, named=copy)
                code, out = self.run_check()
                self.assertEqual(code, 0, out)

    def test_missing_modified_date_is_damaged(self):
        copy = key_json(IN_USE, IN_USE_FP, modified=None)
        self.set_backups(encrypted=IN_USE_FP, configured=copy)
        self.titled(ID_COPY, TITLE, primary=copy, named=copy)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: DAMAGED", out)

    def test_cut_off_copy_is_damaged_not_matched(self):
        cut = base64.b64encode(IN_USE).decode()[:-6]
        copy = key_json(IN_USE, IN_USE_FP, data=cut)
        self.set_backups(encrypted=IN_USE_FP, configured=copy)
        self.titled(ID_COPY, TITLE, primary=copy, named=copy)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: DAMAGED", out)

    def test_encrypted_backups_without_configured_key_exit_3_and_are_not_called_unencrypted(self):
        self.set_backups(encrypted=IN_USE_FP, configured=None)
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 3, out)
        self.assertIn("Configured key file %s: missing." % "/etc/pve/priv/storage/pbs-nas.enc", out)
        self.assertIn("Backups that report key %s: guests 9000, 20130, 20131, 30000." % IN_USE_FP, out)
        self.assertNotIn("not encrypted", out)
        self.assertNotIn("MATCH", out.replace("NO MATCH", "").replace("NOT THE CONFIGURED FILE", ""))

    def test_unencrypted_backups_without_configured_key_exit_3(self):
        self.set_backups(encrypted=None, configured=None)
        code, out = self.run_check()
        self.assertEqual(code, 3, out)
        self.assertIn("Backups that are not encrypted: guests 9000, 20130, 20131, 30000.", out)

    def test_inventory_outage_does_not_stop_the_comparison(self):
        self.set_backups(encrypted=None, configured=CONFIGURED, inventory_text="INVENTORY-FAILED")
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Backup inventory: unavailable", out)
        self.assertIn("Named file pbs-nas.enc: MATCH", out)

    def test_invalid_backup_fingerprint_is_not_printed_and_does_not_stop_the_comparison(self):
        bogus = "bogus<script>x"
        inventory = json.dumps([{"vmid": 9000, "encrypted": bogus}])
        self.set_backups(encrypted=None, configured=CONFIGURED, inventory_text=inventory)
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Backup inventory: unavailable", out)
        self.assertNotIn(bogus, out)

    def test_a_key_file_digest_that_is_not_a_digest_stops_the_check(self):
        bogus = "not-a-digest<b>"
        (self.dir / "ssh_out.txt").write_text(
            "---INVENTORY---\n[]\n---KEY---\n" + bogus + "\n"
        )
        code, out = self.run_check()
        self.assertEqual(code, 4, out)
        self.assertIn("STOPPED: the key file digest was not a SHA-256 digest.", out)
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
        leak = "error: " + base64.b64encode(IN_USE).decode() + " " + CONFIGURED.decode()
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        (self.dir / "op_list.json").write_text(json.dumps(self.listing))
        (self.dir / "op_fail").write_text(leak)
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertEqual(result.returncode, 4, out)
        self.assertIn("STOPPED: the item read failed with status 1.", out)
        self.assertNotIn("error:", out)
        self.assertNoKeyMaterial(out)

    def test_a_file_the_proxmox_loader_rejects_is_damaged_and_never_matches(self):
        # Each file is the in-use key, so only the rule it breaks decides the result. Proxmox's loader
        # rejects repeated keys, string KDF values, unknown KDF variants and non-ASCII digits in dates.
        b64 = base64.b64encode(IN_USE).decode()
        head = '"created":"%s","modified":"%s"' % (CREATED, CREATED)
        arabic_zero = "٠"
        broken = {
            "duplicate data key": '{"kdf":null,%s,"data":"%s","data":"%s","fingerprint":"%s"}' % (head, b64, b64, IN_USE_FP),
            "duplicate created key": '{"kdf":null,"created":"%s","created":"%s","modified":"%s","data":"%s"}'
            % (CREATED, CREATED, CREATED, b64),
            "kdf string None": '{"kdf":"None",%s,"data":"%s"}' % (head, b64),
            "kdf string none": '{"kdf":"none",%s,"data":"%s"}' % (head, b64),
            "kdf unknown variant": '{"kdf":{"Argon2":{"salt":""}},%s,"data":"%s"}' % (head, b64),
            "Arabic-Indic digit in created": '{"kdf":null,"created":"2026-01-05T09:30:%s%sZ","modified":"%s","data":"%s"}'
            % (arabic_zero, arabic_zero, CREATED, b64),
            "fullwidth digit in modified": '{"kdf":null,"created":"%s","modified":"2026-01-05T09:30:００Z","data":"%s"}'
            % (CREATED, b64),
        }
        for label, text in broken.items():
            with self.subTest(label):
                self.listing = []
                raw = text.encode("utf-8")
                self.set_backups(encrypted=IN_USE_FP, configured=raw)
                self.titled(ID_COPY, TITLE, primary=raw, named=raw)
                code, out = self.run_check()
                self.assertEqual(code, 1, out)
                self.assertIn("Named file pbs-nas.enc: DAMAGED", out)
                self.assertNotIn("is byte for byte", out)

    def test_a_non_string_hint_is_damaged_and_never_matches(self):
        # Proxmox's loader reads hint as an optional string, so a number is a file it rejects.
        b64 = base64.b64encode(IN_USE).decode()
        for hint in ["5", "[]", "true"]:
            with self.subTest(hint=hint):
                self.listing = []
                raw = ('{"kdf":null,"created":"%s","modified":"%s","data":"%s","hint":%s}'
                       % (CREATED, CREATED, b64, hint)).encode("utf-8")
                self.set_backups(encrypted=IN_USE_FP, configured=raw)
                self.titled(ID_COPY, TITLE, primary=raw, named=raw)
                code, out = self.run_check()
                self.assertEqual(code, 1, out)
                self.assertIn("Named file pbs-nas.enc: DAMAGED", out)

    def test_a_date_with_a_trailing_newline_is_damaged_and_never_matches(self):
        # $ in a regex also matches before a final newline; the date must match the whole string.
        b64 = base64.b64encode(IN_USE).decode()
        raw = ('{"kdf":null,"created":"%s\\n","modified":"%s","data":"%s"}'
               % (CREATED, CREATED, b64)).encode("utf-8")
        self.set_backups(encrypted=IN_USE_FP, configured=raw)
        self.titled(ID_COPY, TITLE, primary=raw, named=raw)
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("Named file pbs-nas.enc: DAMAGED", out)
        self.assertNotIn("is byte for byte", out)

    def test_an_inventory_fingerprint_with_a_trailing_newline_is_not_accepted(self):
        inventory = json.dumps([{"vmid": 9000, "encrypted": IN_USE_FP + "\n"}])
        self.set_backups(encrypted=None, configured=CONFIGURED, inventory_text=inventory)
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Backup inventory: unavailable", out)

    def test_the_named_file_is_read_byte_exact_so_an_identical_copy_matches(self):
        # The stand-in adds a newline when op read gets no --no-newline flag, so dropping the flag fails here.
        self.titled(ID_COPY, TITLE, primary=CONFIGURED, named=CONFIGURED)
        code, out = self.run_check()
        self.assertEqual(code, 0, out)
        self.assertIn("Named file pbs-nas.enc: MATCH", out)

    def test_no_key_material_escapes_on_an_unexpected_exception(self):
        # A listing item whose files field is a number makes the check raise TypeError, which the
        # generic handler reports by type name only. The key text placed in the item must not reach the output.
        leak = base64.b64encode(IN_USE).decode()
        self.listing.append({"id": ID_COPY, "title": TITLE})
        (self.dir / "items" / (TITLE + ".json")).write_text(json.dumps(
            {"id": leak, "title": TITLE, "category": "DOCUMENT", "files": 5}
        ))
        (self.dir / "op_list.json").write_text(json.dumps(self.listing))
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertEqual(result.returncode, 4, out)
        self.assertIn("STOPPED: unexpected TypeError.", out)
        self.assertNoKeyMaterial(out)
        self.assertNotIn(leak, out)

    def test_no_key_material_escapes_when_ssh_fails(self):
        (self.dir / "ssh_fail").write_text("denied for " + base64.b64encode(IN_USE).decode())
        result = self.run_script()
        out = result.stdout.decode() + result.stderr.decode()
        self.assertEqual(result.returncode, 4, out)
        self.assertIn("STOPPED: the ssh login to pve-next failed with status 255.", out)
        self.assertNoKeyMaterial(out)


# Runs the real script as __main__ in a child process. Only subprocess.run is replaced, so every
# command the checker would run returns a canned answer, and a vault call raises the exception the
# test names with the message the test builds. The exception goes through the script's own handler.
DRIVER = r"""
import json, runpy, subprocess, sys
spec = json.load(sys.stdin)
exc_type = {"RuntimeError": RuntimeError, "OSError": OSError, "KeyError": KeyError, "ValueError": ValueError}[spec["exc"]]
def fake_run(argv, *args, **kwargs):
    if argv[0] == "ssh":
        return subprocess.CompletedProcess(argv, 0, stdout=spec["ssh"].encode(), stderr=b"")
    raise exc_type(spec["message"])
subprocess.run = fake_run
sys.argv = [spec["script"], "andrew@pve-next", "home-ops"]
runpy.run_path(spec["script"], run_name="__main__")
"""


class NeverPrintsKey(unittest.TestCase):
    """Property check with a fixed seed: the real script never prints key material, whatever an exception says.

    Rule: the check never prints key contents on any path, including a failure. The keys are disposable
    random 32-byte keys drawn from a fixed seed, and the failure messages carry each form of the key.
    """

    SEED = 20261222
    CASES = 10

    def test_no_exception_text_carrying_key_material_reaches_the_output(self):
        rng = random.Random(self.SEED)
        ssh = "---INVENTORY---\n[]\n---KEY---\n" + "0" * 64 + "  /etc/pve/priv/storage/pbs-nas.enc\n"
        for case in range(self.CASES):
            raw = bytes(rng.randrange(256) for _ in range(32))
            forms = [
                base64.b64encode(raw).decode(),
                raw.hex(),
                repr(raw),
                hashlib.sha256(raw).hexdigest(),
                json.dumps({"data": base64.b64encode(raw).decode()}),
            ]
            for exc in ["RuntimeError", "OSError", "KeyError", "ValueError"]:
                for form in forms:
                    with self.subTest(case=case, exc=exc, form=form[:12]):
                        spec = {"script": str(SCRIPT), "ssh": ssh, "exc": exc,
                                "message": "failure carrying " + form}
                        result = subprocess.run([sys.executable, "-I", "-c", DRIVER],
                                                input=json.dumps(spec).encode(), capture_output=True)
                        text = result.stdout.decode() + result.stderr.decode()
                        self.assertEqual(result.returncode, 4, text)
                        # run() turns an OSError into its own fixed stop line; the other types reach the generic handler.
                        if exc == "OSError":
                            self.assertIn("STOPPED: the vault listing could not start.", text)
                        else:
                            self.assertIn("STOPPED: unexpected %s." % exc, text)
                        for leaked in [form, base64.b64encode(raw).decode(), raw.hex(), repr(raw)]:
                            self.assertNotIn(leaked, text)


if __name__ == "__main__":
    unittest.main()
