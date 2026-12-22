"""Check, read-only, whether 1Password holds a copy of pve-next's VM backup key.

    python3 -I apps/pve/scripts/check-key-copy.py <ssh target, such as andrew@pve-next> [vault, default home-ops]

Run it on a computer where 1Password and its SSH agent are unlocked. It:
  1. reads on pve-next, through sudo, the fingerprint saved on each backup in the
     pbs-nas storage, and the fingerprint of the key file in use (never the key);
  2. lists the vault's items and keeps those whose title, field labels or file
     names mention pbs, pve, proxmox, backup, encrypt, truenas or .enc;
  3. in those items only, reads attached files, documents, notes and fields
     labelled like a key, works out the fingerprint of any Proxmox Backup key it
     finds, and compares it with the one in use.
It prints names, fingerprints and MATCH or NO MATCH. It never prints, saves or
logs a key or any other value, and it changes nothing anywhere.
"""
import base64
import hashlib
import json
import re
import subprocess
import sys

STORAGE = "pbs-nas"
KEY_FILE = "/etc/pve/priv/storage/%s.enc" % STORAGE
NAMES = re.compile(r"pbs|pve|proxmox|backup|encrypt|truenas|\.enc", re.I)
KEYISH_FIELD = re.compile(r"key|enc|pbs|backup", re.I)
FINGERPRINT_INPUT = hashlib.sha256(b"Proxmox Backup Encryption Key Fingerprint").digest()


def run(argv, binary=False):
    result = subprocess.run(argv, capture_output=True)
    if result.returncode != 0:
        # stderr of ssh, sudo and op carries no secret values
        message = result.stderr.decode(errors="replace").strip().splitlines()
        raise RuntimeError("%s failed: %s" % (argv[0], message[-1] if message else result.returncode))
    return result.stdout if binary else result.stdout.decode()


def json_documents(text):
    decoder, at, found = json.JSONDecoder(), 0, []
    while True:
        start = text.find("{", at)
        brace = text.find("[", at)
        if start < 0 or (0 <= brace < start):
            start = brace
        if start < 0:
            return found
        try:
            value, end = decoder.raw_decode(text, start)
        except ValueError:
            at = start + 1
            continue
        found.append(value)
        at = end


def fingerprint_of(raw):
    """(verdict, fingerprint) for text that may hold a key; never returns the key."""
    text = raw.decode(errors="replace") if isinstance(raw, bytes) else raw
    for config in json_documents(text):
        if not isinstance(config, dict) or "data" not in config:
            continue
        if config.get("kdf") not in (None, "None", "none"):
            return "PASSPHRASE", None
        try:
            key = base64.b64decode(config["data"], validate=True)
        except Exception:
            return "DAMAGED", None
        if len(key) != 32:
            return "DAMAGED", None
        id_key = hashlib.pbkdf2_hmac("sha256", key, b"_id_key", 10)
        digest = hashlib.sha256(FINGERPRINT_INPUT + id_key).hexdigest()
        fingerprint = ":".join(digest[i:i + 2] for i in range(0, 64, 2))
        stored = config.get("fingerprint")
        if stored and stored.lower() != fingerprint:
            return "DAMAGED", None
        return "KEY", fingerprint
    return "NOT A KEY", None


def in_use(target):
    """Fingerprints: (the key in use, {older fingerprint: guests})."""
    script = (
        "set -e; node=$(hostname); "
        "pvesh get /nodes/$node/storage/%s/content --output-format json; echo; "
        "if [ -e %s ]; then proxmox-backup-client key show %s --output-format json; "
        "else echo '{\"missing\": true}'; fi" % (STORAGE, KEY_FILE, KEY_FILE)
    )
    out = run(["ssh", target, "sudo sh -c '%s'" % script.replace("'", "'\\''")])
    docs = json_documents(out)
    backups, keyinfo = docs[0], docs[1]
    newest, by_key = {}, {}
    for item in backups:
        vmid, mark = item.get("vmid"), (item.get("encrypted") or "not encrypted").lower()
        by_key.setdefault(mark, set()).add(vmid)
        if vmid not in newest or item.get("ctime", 0) > newest[vmid][0]:
            newest[vmid] = (item.get("ctime", 0), mark)
    print("Newest backup of each guest in %s:" % STORAGE)
    for vmid in sorted(newest, key=int):
        print("  %s: %s" % (vmid, newest[vmid][1]))
    print("All backups, by key:")
    for mark in sorted(by_key):
        print("  %s: guests %s" % (mark, ", ".join(str(v) for v in sorted(by_key[mark], key=int))))
    # The last backup run: every backup made within a day and a half of the newest one.
    latest = max([item.get("ctime", 0) for item in backups] or [0])
    last_run = {(item.get("encrypted") or "not encrypted").lower()
                for item in backups if item.get("ctime", 0) >= latest - 36 * 3600}
    if keyinfo.get("missing"):
        print("Key file %s: missing" % KEY_FILE)
        current = {mark for mark in last_run if ":" in mark}
    else:
        fingerprint = (keyinfo.get("fingerprint") or "").lower()
        print("Key file %s: present, fingerprint %s" % (KEY_FILE, fingerprint or "not recorded"))
        current = {fingerprint} if fingerprint else {mark for mark in last_run if ":" in mark}
    older = {mark: guests for mark, guests in by_key.items() if ":" in mark and mark not in current}
    return current, older


def copies(vault, current, older):
    items = json.loads(run(["op", "item", "list", "--vault", vault, "--format", "json"]))
    print("Items in %s: %d" % (vault, len(items)))
    results = []
    for summary in items:
        item = json.loads(run(["op", "item", "get", summary["id"], "--vault", vault, "--format", "json"]))
        title = item.get("title", "")
        files = [f.get("name", "") for f in item.get("files") or []]
        fields = item.get("fields") or []
        labels = [f.get("label", "") for f in fields]
        if not any(NAMES.search(name or "") for name in [title] + files + labels):
            continue
        print("Candidate: %s | files: %s | fields: %s" % (title, ", ".join(files) or "none", ", ".join(labels) or "none"))
        places = []
        if item.get("category") == "DOCUMENT":
            places.append(("document", run(["op", "document", "get", item["id"], "--vault", vault], binary=True)))
        else:
            for name in files:
                places.append(("file " + name, run(["op", "read", "op://%s/%s/%s" % (vault, item["id"], name)], binary=True)))
        for field in fields:
            if field.get("purpose") == "NOTES" or KEYISH_FIELD.search(field.get("label") or ""):
                if field.get("value"):
                    places.append(("field " + (field.get("label") or "?"), field["value"]))
        for where, content in places:
            verdict, fingerprint = fingerprint_of(content)
            if verdict == "KEY":
                if fingerprint in current:
                    verdict = "MATCH"
                elif fingerprint in older:
                    verdict = "OLDER KEY ONLY (opens older backups of guests %s)" % ", ".join(
                        str(v) for v in sorted(older[fingerprint], key=int))
                else:
                    verdict = "NO MATCH (fingerprint %s)" % fingerprint
            if verdict != "NOT A KEY":
                results.append(verdict)
                print("  %s: %s" % (where, verdict))
    return results


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    target, vault = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else "home-ops")
    current, older = in_use(target)
    if not current:
        print("RESULT: pve-next uses no encryption key for %s, so its newest backups are not encrypted." % STORAGE)
        sys.exit(3)
    if len(current) > 1:
        print("NOTE: the newest backups use more than one key: %s" % ", ".join(sorted(current)))
    results = copies(vault, current, older)
    if "MATCH" in results:
        print("RESULT: a copy that matches the key in use is in %s." % vault)
        sys.exit(0)
    print("RESULT: no copy of the key in use is in %s." % vault)
    sys.exit(1)


try:
    main()
except (RuntimeError, ValueError, IndexError, KeyError, OSError) as error:
    # These messages name a command, a file or a position, never a value. OSError covers
    # a missing ssh or op program, which would otherwise end in a traceback.
    print("STOPPED: %s: %s" % (type(error).__name__, error))
    sys.exit(4)
