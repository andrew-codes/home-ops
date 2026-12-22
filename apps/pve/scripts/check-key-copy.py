"""Check, read-only, whether the 1Password copy of pve-next's VM backup key matches the key in use.

    python3 -I apps/pve/scripts/check-key-copy.py andrew@pve-next home-ops

Run it from the repository root on a computer where 1Password and its SSH login to
pve-next are approved. It reads:
  1. on pve-next, through sudo: the fingerprint of the configured key file
     /etc/pve/priv/storage/pbs-nas.enc, and the fingerprint each backup in the pbs-nas
     storage reports. The key itself is never read into the output.
  2. in the vault, only the item titled "pve-next VM backup encryption key": its document,
     or its file named pbs-nas.enc. No other item, file or field is read.
It prints fixed status words, fingerprints and guest IDs only, and changes nothing.

Exit status: 0 a copy matches the configured key; 1 no copy matches it; 3 pve-next has no
configured key file; 4 the check stopped, and STOPPED names only the step that failed.
"""
import base64
import hashlib
import json
import subprocess
import sys

STORAGE = "pbs-nas"
KEY_FILE = "/etc/pve/priv/storage/%s.enc" % STORAGE
ITEM_TITLE = "pve-next VM backup encryption key"
FILE_NAME = "pbs-nas.enc"
FINGERPRINT_INPUT = hashlib.sha256(b"Proxmox Backup Encryption Key Fingerprint").digest()
SPLIT = "---KEY---"


class Stop(Exception):
    """The check cannot go on. The message is fixed text, never output from a command."""


def run(argv, what, stdin=None):
    try:
        result = subprocess.run(argv, input=stdin, capture_output=True)
    except OSError:
        raise Stop("%s could not start" % what)
    if result.returncode != 0:
        # The command's own stderr is dropped: it could hold anything, key text included.
        raise Stop("%s failed with status %d" % (what, result.returncode))
    return result.stdout


def load_json(raw, what):
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise Stop("%s did not answer with JSON" % what)


def fingerprint_of(key):
    """The Proxmox Backup fingerprint of a 32-byte key (the upstream formula)."""
    id_key = hashlib.pbkdf2_hmac("sha256", key, b"_id_key", 10)
    digest = hashlib.sha256(FINGERPRINT_INPUT + id_key).hexdigest()
    return ":".join(digest[i:i + 2] for i in range(0, 64, 2))


def classify(raw):
    """(status, fingerprint) for the bytes of a key file. The whole file must be one key config."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return "DAMAGED", None
    try:
        config = json.loads(text)
    except ValueError:
        # Extra text after a key config, or a cut-off one, is damage, not a key.
        return ("DAMAGED", None) if '"data"' in text else ("NOT A KEY", None)
    if not isinstance(config, dict) or "data" not in config:
        return "NOT A KEY", None
    if config.get("kdf") not in (None, "None", "none"):
        return "PASSPHRASE", None
    try:
        key = base64.b64decode(config["data"], validate=True)
    except (TypeError, ValueError):
        return "DAMAGED", None
    if len(key) != 32:
        return "DAMAGED", None
    fingerprint = fingerprint_of(key)
    stored = config.get("fingerprint")
    if stored is not None and str(stored).lower() != fingerprint:
        # A file whose stored fingerprint disagrees with its key is damaged even when the bytes match.
        return "DAMAGED", None
    return "KEY", fingerprint


def read_pve_next(target):
    script = (
        "set -e; node=$(hostname); "
        "pvesh get /nodes/$node/storage/%s/content --output-format json; echo '%s'; "
        "if [ -e %s ]; then proxmox-backup-client key show %s --output-format json; "
        "else echo '{\"missing\": true}'; fi" % (STORAGE, SPLIT, KEY_FILE, KEY_FILE)
    )
    out = run(["ssh", target, "sudo sh -c '%s'" % script.replace("'", "'\\''")], "the ssh login to pve-next")
    if out.count(SPLIT.encode()) != 1:
        raise Stop("pve-next answered in an unexpected shape")
    backups_raw, key_raw = out.split(SPLIT.encode() + b"\n", 1)
    backups = load_json(backups_raw, "the backup listing")
    keyinfo = load_json(key_raw, "the key file query")
    return backups, keyinfo


def summarize_backups(backups):
    """Backups grouped by the key each one reports; no time window, every backup counts."""
    by_key = {}
    for item in backups:
        mark = (item.get("encrypted") or "not encrypted").lower()
        by_key.setdefault(mark, set()).add(item.get("vmid"))
    return by_key


def copies_in_vault(vault):
    items = load_json(run(["op", "item", "list", "--vault", vault, "--format", "json"], "the vault listing"),
                      "the vault listing")
    matches = [item for item in items if item.get("title") == ITEM_TITLE]
    found = []
    for summary in matches:
        item = load_json(
            run(["op", "item", "get", summary["id"], "--vault", vault, "--format", "json"], "an item read"),
            "an item read",
        )
        if item.get("category") == "DOCUMENT":
            found.append(("document", run(["op", "document", "get", summary["id"], "--vault", vault],
                                          "a document read")))
        elif any(f.get("name") == FILE_NAME for f in item.get("files") or []):
            found.append(("file %s" % FILE_NAME, run(
                ["op", "read", "op://%s/%s/%s" % (vault, summary["id"], FILE_NAME)], "a file read")))
    return found


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 4
    target, vault = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "home-ops")
    backups, keyinfo = read_pve_next(target)
    by_key = summarize_backups(backups)

    if keyinfo.get("missing"):
        print("Configured key file %s: missing." % KEY_FILE)
        print("RESULT: pve-next has no configured key file, so there is nothing to compare.")
        return 3
    configured = (keyinfo.get("fingerprint") or "").lower()
    if not configured:
        raise Stop("the key file query gave no fingerprint")
    print("Configured key file %s: fingerprint %s." % (KEY_FILE, configured))
    for mark in sorted(by_key):
        guests = ", ".join(str(v) for v in sorted(by_key[mark], key=lambda v: int(v or 0)))
        if mark == configured:
            print("Backups that report the configured key: guests %s." % guests)
        elif mark == "not encrypted":
            print("Backups that are not encrypted: guests %s." % guests)
        else:
            print("Backups that report another key: guests %s." % guests)

    found = copies_in_vault(vault)
    if not found:
        print("Vault %s: no item titled \"%s\" with its document or %s." % (vault, ITEM_TITLE, FILE_NAME))
        print("RESULT: no copy of the configured key is in %s." % vault)
        return 1
    matched = False
    for where, raw in found:
        status, fingerprint = classify(raw)
        if status == "KEY":
            if fingerprint == configured:
                status, matched = "MATCH", True
            elif fingerprint in by_key:
                guests = ", ".join(str(v) for v in sorted(by_key[fingerprint], key=lambda v: int(v or 0)))
                status = "OLDER KEY ONLY (opens backups of guests %s)" % guests
            else:
                status = "NO MATCH"
        print("%s: %s" % (where, status))
    if matched:
        print("RESULT: a copy that matches the configured key is in %s." % vault)
        return 0
    print("RESULT: no copy of the configured key is in %s." % vault)
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Stop as stop:
        print("STOPPED: %s." % stop)
        sys.exit(4)
    except Exception as error:
        # Only the exception's type, never its text: a message could carry key material.
        print("STOPPED: unexpected %s." % type(error).__name__)
        sys.exit(4)
