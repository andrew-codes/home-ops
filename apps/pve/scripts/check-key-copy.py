"""Check, read-only, whether the 1Password copy of pve-next's VM backup key matches the configured key.

    python3 -I apps/pve/scripts/check-key-copy.py andrew@pve-next home-ops

Run it from the repository root on a computer where 1Password and its SSH login to
pve-next are approved. It reads:
  1. on pve-next, through sudo: the fingerprint of the configured key file
     /etc/pve/priv/storage/pbs-nas.enc. The key itself is never printed. It also reads
     the backup inventory of the pbs-nas storage. An inventory outage is reported on its
     own line and does not stop the comparison.
  2. in the vault, only items titled "pve-next VM backup encryption key" that hold a file
     named pbs-nas.enc: a document of that name, or a file of that name on the item.
     No other item, file or field is read.
It prints status words, validated fingerprints, item IDs and guest IDs only, and changes
nothing.

Exit status: 0 a copy matches the configured key; 1 no copy matches it; 3 pve-next has no
configured key file (backup lines may still show what the backups report); 4 the check
stopped, and the STOPPED line names only the step that failed.
"""
import base64
import hashlib
import json
import re
import subprocess
import sys
import time

STORAGE = "pbs-nas"
KEY_FILE = "/etc/pve/priv/storage/%s.enc" % STORAGE
ITEM_TITLE = "pve-next VM backup encryption key"
FILE_NAME = "pbs-nas.enc"
FINGERPRINT_INPUT = hashlib.sha256(b"Proxmox Backup Encryption Key Fingerprint").digest()
FINGERPRINT = re.compile(r"^[0-9a-f]{2}(:[0-9a-f]{2}){31}$")
# Proxmox writes key dates as Unix seconds. Anything before 2001, or after a day from now, is not a date it wrote.
EARLIEST = 978307200
INVENTORY_MARK = "---INVENTORY---"
KEY_MARK = "---KEY---"
INVENTORY_FAILED = "INVENTORY-FAILED"
ITEM_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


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


def valid_fingerprint(value):
    """The lower-case fingerprint, or None when the value is not one. Only validated values are printed."""
    if not isinstance(value, str):
        return None
    value = value.lower()
    return value if FINGERPRINT.match(value) else None


def valid_date(value, now):
    return isinstance(value, int) and not isinstance(value, bool) and EARLIEST <= value <= now + 86400


def fingerprint_of(key):
    """The Proxmox Backup fingerprint of a 32-byte key (the upstream formula)."""
    id_key = hashlib.pbkdf2_hmac("sha256", key, b"_id_key", 10)
    digest = hashlib.sha256(FINGERPRINT_INPUT + id_key).hexdigest()
    return ":".join(digest[i:i + 2] for i in range(0, 64, 2))


def classify(raw, now):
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
    if not valid_date(config.get("created"), now):
        return "DAMAGED", None
    if "modified" in config and not valid_date(config["modified"], now):
        return "DAMAGED", None
    fingerprint = fingerprint_of(key)
    stored = config.get("fingerprint")
    if stored is not None and str(stored).lower() != fingerprint:
        # A file whose stored fingerprint disagrees with its key is damaged even when the bytes match.
        return "DAMAGED", None
    return "KEY", fingerprint


def read_pve_next(target):
    """(inventory or None, key info). The inventory may fail on its own; the key query may not."""
    script = (
        "node=$(hostname); "
        "echo '%s'; "
        "if out=$(pvesh get /nodes/$node/storage/%s/content --output-format json 2>/dev/null); "
        "then printf '%%s\\n' \"$out\"; else echo '%s'; fi; "
        "echo '%s'; "
        "if [ -e %s ]; then proxmox-backup-client key show %s --output-format json; "
        "else echo '{\"missing\": true}'; fi"
        % (INVENTORY_MARK, STORAGE, INVENTORY_FAILED, KEY_MARK, KEY_FILE, KEY_FILE)
    )
    out = run(["ssh", target, "sudo sh -c '%s'" % script.replace("'", "'\\''")], "the ssh login to pve-next")
    text = out.decode("utf-8", errors="replace")
    if text.count(KEY_MARK + "\n") != 1 or text.count(INVENTORY_MARK + "\n") != 1:
        raise Stop("pve-next answered in an unexpected shape")
    head, key_part = text.split(KEY_MARK + "\n", 1)
    inventory_part = head.split(INVENTORY_MARK + "\n", 1)[1].strip()
    inventory = None
    if inventory_part and inventory_part != INVENTORY_FAILED:
        try:
            inventory = json.loads(inventory_part)
        except ValueError:
            inventory = None
    keyinfo = load_json(key_part.encode("utf-8"), "the key file query")
    if not isinstance(keyinfo, dict):
        raise Stop("the key file query did not answer with an object")
    return inventory, keyinfo


def inventory_by_key(inventory):
    """{fingerprint or 'not encrypted': set of guest IDs}, or None when the inventory is unusable."""
    if not isinstance(inventory, list):
        return None
    grouped = {}
    for item in inventory:
        vmid = item.get("vmid") if isinstance(item, dict) else None
        if not isinstance(vmid, int) or isinstance(vmid, bool):
            return None
        encrypted = item.get("encrypted")
        if encrypted in (None, ""):
            mark = "not encrypted"
        else:
            mark = valid_fingerprint(encrypted)
            if mark is None:
                return None
        grouped.setdefault(mark, set()).add(vmid)
    return grouped


def guests(vmids):
    return ", ".join(str(v) for v in sorted(vmids))


def copies_in_vault(vault):
    """(item ID, document or file label, bytes) for each titled item holding a file named pbs-nas.enc."""
    listing = load_json(run(["op", "item", "list", "--vault", vault, "--format", "json"], "the vault listing"),
                        "the vault listing")
    if not isinstance(listing, list):
        raise Stop("the vault listing did not answer with a list")
    found = []
    for summary in listing:
        if not isinstance(summary, dict) or summary.get("title") != ITEM_TITLE:
            continue
        item_id = summary.get("id")
        if not isinstance(item_id, str) or not ITEM_ID.match(item_id):
            raise Stop("the vault listing gave an item ID that is not valid")
        item = load_json(run(["op", "item", "get", item_id, "--vault", vault, "--format", "json"], "an item read"),
                         "an item read")
        names = [f.get("name") for f in item.get("files") or [] if isinstance(f, dict)]
        if FILE_NAME not in names:
            found.append((item_id, None, None))
            continue
        if item.get("category") == "DOCUMENT":
            raw = run(["op", "document", "get", item_id, "--vault", vault], "a document read")
            found.append((item_id, "document", raw))
        else:
            raw = run(["op", "read", "op://%s/%s/%s" % (vault, item_id, FILE_NAME)], "a file read")
            found.append((item_id, "file %s" % FILE_NAME, raw))
    return found


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 4
    target, vault = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "home-ops")
    inventory, keyinfo = read_pve_next(target)
    grouped = inventory_by_key(inventory)

    if grouped is None:
        print("Backup inventory: unavailable, so the backups are not listed. The comparison goes on.")
        grouped = {}
    else:
        for mark in sorted(grouped, key=str):
            if mark == "not encrypted":
                print("Backups that are not encrypted: guests %s." % guests(grouped[mark]))
            else:
                print("Backups that report key %s: guests %s." % (mark, guests(grouped[mark])))

    now = int(time.time())
    if keyinfo.get("missing"):
        print("Configured key file %s: missing." % KEY_FILE)
        print("RESULT: pve-next has no configured key file, so there is nothing to compare.")
        return 3
    configured = valid_fingerprint(keyinfo.get("fingerprint"))
    if configured is None:
        raise Stop("the key file query gave no valid fingerprint")
    print("Configured key file %s: fingerprint %s." % (KEY_FILE, configured))

    found = copies_in_vault(vault)
    if not found:
        print("Vault %s: no item titled \"%s\" holds a file named %s." % (vault, ITEM_TITLE, FILE_NAME))
        print("RESULT: no copy of the configured key is in %s." % vault)
        return 1
    matched = False
    for item_id, label, raw in found:
        if label is None:
            print("item %s: no file named %s, not checked" % (item_id, FILE_NAME))
            continue
        status, fingerprint = classify(raw, now)
        if status == "KEY":
            if fingerprint == configured:
                status, matched = "MATCH", True
            elif fingerprint in grouped:
                status = "OLDER KEY ONLY (opens backups of guests %s)" % guests(grouped[fingerprint])
            else:
                status = "NO MATCH"
        print("item %s, %s: %s" % (item_id, label, status))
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
