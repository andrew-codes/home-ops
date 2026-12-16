#!/usr/bin/env python3
"""Adds a USER FULL_CONTROL entry to every existing file and directory under
a dataset path, for each given uid, keeping every entry already there.

Usage: add-user-to-acls.py <path> <sample> <state> <batch> <batches> <uid> [<uid> ...]

The play runs it once per batch, 1 to <batches>, so that Ansible can print a
line between them. Each run holds one middleware connection. Batch 1 lists the
share into <state>, directories first so that new and replaced files inherit the
entry; the last batch lists it again for paths created since.

<state> is kept outside the share and is on disk before the first write. The play
removes it after the last batch and runs the pass whenever it exists, so a run
that stopped partway is finished by the next one. The sample is the file the play
reads afterwards to decide the work is done, and it is written last.

Why per path and not filesystem.setacl with recursive: a recursive setacl
copies one ACL over every path and so drops the entries a path has of its own.
Why not filesystem.add_to_acl: it reads only the root's ACL and writes nothing
when the root already holds the entry. A path that already holds an exact
entry for the uid is skipped, so a rerun only touches what is still missing.
Directories get an inheriting entry, files a plain one. Symlinks and paths
that do not have an NFSv4 ACL are skipped, and a path that disappears is
counted as gone. Prints one JSON line of running totals.
"""
import json
import os
import sys

from truenas_api_client import Client, ClientException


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


def listing(root, sample):
    """Every path to write before the sample, directories first."""
    dirs, files = [], []
    for base, subdirs, names in os.walk(root, followlinks=False):
        dirs += [os.path.join(base, n) for n in subdirs]
        files += [os.path.join(base, n) for n in names]
    return [p for p in dirs + files if p != sample]


def add_entries(client, path, uids):
    current = client.call("filesystem.getacl", path)
    if current["acltype"] != "NFS4":
        return "skipped"
    is_dir = os.path.isdir(path)
    added = [entry(u, is_dir) for u in uids if not holds(current["acl"], entry(u, is_dir))]
    if not added:
        return "kept"
    kept = [
        {k: ace[k] for k in ("tag", "id", "type", "perms", "flags")}
        for ace in current["acl"]
    ]
    # validate_effective_acl off, as the middleware's own add_to_acl does:
    # the check wants every principal already in the ACL to pass through the
    # parent folders, which is not what this play changes.
    body = {
        "path": path,
        "dacl": kept + added,
        "options": {"recursive": False, "validate_effective_acl": False},
    }
    client.call("filesystem.setacl", body, job=True)
    return "changed"


def handle(client, path, uids):
    """What happened to the path, or None for a symlink."""
    if os.path.islink(path):
        return None
    try:
        return add_entries(client, path, uids)
    except ClientException as error:
        if not os.path.lexists(path):
            return "gone"
        sys.exit("the middleware refused %s: %s" % (path, error))


def save(state_file, state):
    # Replaced whole, so that a stopped run never leaves half a file for the
    # next one to read.
    with open(state_file + ".new", "w") as f:
        json.dump(state, f)
    os.replace(state_file + ".new", state_file)


def main():
    root, sample, state_file = sys.argv[1:4]
    batch, batches = int(sys.argv[4]), int(sys.argv[5])
    uids = [int(u) for u in sys.argv[6:]]
    if batch == 1:
        state = {"uids": uids, "paths": listing(root, sample), "seen": 0, "changed": 0, "skipped": 0, "gone": 0}
        save(state_file, state)
    else:
        with open(state_file) as f:
            state = json.load(f)
    paths = state["paths"]
    count = len(paths)
    todo = paths[(batch - 1) * count // batches : batch * count // batches]
    later = []
    if batch == batches:
        listed = set(paths)
        later = [p for p in listing(root, sample) if p not in listed]
        todo += later + [sample]
    changed_before = state["changed"]
    result = None
    with Client() as client:
        for path in todo:
            result = handle(client, path, uids)
            if result is None:
                continue
            if result == "gone":
                state["gone"] += 1
                continue
            state["seen"] += 1
            if result != "kept":
                state[result] += 1
    save(state_file, state)
    # The listing holds the sample back.
    total = count + len(later) + 1
    report = {k: state[k] for k in ("seen", "changed", "skipped", "gone")}
    report.update(
        total=total,
        reached=total if batch == batches else batch * count // batches,
        batch_changed=state["changed"] - changed_before,
        # The last path of the last batch is the sample.
        sample_gone=batch == batches and result == "gone",
    )
    print(json.dumps(report))


main()
