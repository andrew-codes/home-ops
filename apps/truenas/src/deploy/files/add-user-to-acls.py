#!/usr/bin/env python3
"""Adds a USER FULL_CONTROL entry to every existing file and directory under
a dataset path, for each given uid, keeping every entry already there.

Usage: add-user-to-acls.py <path> <uid> [<uid> ...]

Why per path and not filesystem.setacl with recursive: a recursive setacl
copies one ACL over every path and so drops the entries a path has of its own.
Why not filesystem.add_to_acl: it reads only the root's ACL and writes nothing
when the root already holds the entry. A path that already holds an exact
entry for the uid is skipped, so a rerun only touches what is still missing.
Directories get an inheriting entry, files a plain one. Symlinks and paths
that do not have an NFSv4 ACL are skipped. Prints one JSON line.
"""
import json
import os
import subprocess
import sys


def midclt(*args):
    out = subprocess.run(
        ["midclt", "call", *args], check=True, capture_output=True, text=True
    ).stdout
    return json.loads(out) if out.strip() else None


def entry(uid, is_dir):
    return {
        "tag": "USER",
        "id": uid,
        "type": "ALLOW",
        "perms": {"BASIC": "FULL_CONTROL"},
        "flags": {"BASIC": "INHERIT" if is_dir else "NOINHERIT"},
    }


def holds(acl, wanted):
    return any(
        ace["tag"] == "USER"
        and ace["id"] == wanted["id"]
        and ace["type"] == "ALLOW"
        and ace["perms"].get("BASIC") == "FULL_CONTROL"
        for ace in acl
    )


def main():
    root, uids = sys.argv[1], [int(u) for u in sys.argv[2:]]
    seen = changed = skipped = 0
    paths = []
    for base, dirs, files in os.walk(root, followlinks=False):
        paths += [os.path.join(base, n) for n in dirs + files]
    for path in paths:
        if os.path.islink(path):
            continue
        seen += 1
        current = midclt("filesystem.getacl", path)
        if current["acltype"] != "NFS4":
            skipped += 1
            continue
        is_dir = os.path.isdir(path)
        added = [entry(u, is_dir) for u in uids if not holds(current["acl"], entry(u, is_dir))]
        if not added:
            continue
        kept = [
            {k: ace[k] for k in ("tag", "id", "type", "perms", "flags")}
            for ace in current["acl"]
        ]
        body = {"path": path, "dacl": kept + added, "options": {"recursive": False}}
        midclt("-j", "filesystem.setacl", json.dumps(body))
        changed += 1
    print(json.dumps({"seen": seen, "changed": changed, "skipped": skipped}))


main()
