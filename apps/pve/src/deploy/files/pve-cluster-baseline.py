#!/usr/bin/python3
"""Saves what this node had before it entered a cluster: the one copy the recovery steps read.

Three things go in the folder, all readable by root only, since they hold the node's private keys:
  config.db   a consistent copy of the database behind /etc/pve, which puts a node back whole
  etc-pve/    the same content as plain files, to compare a cluster member with
  storage.json  the storages as `pvesh get /storage` shows them

A node that stands alone has not been changed by a join yet, so its copy is always taken again. A
node with a corosync.conf keeps the copy it has: a copy taken then would no longer be the state
before the join. Prints one JSON object: `saved`, `kept` or `missing`.
"""
import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", required=True)
    parser.add_argument("--database", default="/var/lib/pve-cluster/config.db")
    parser.add_argument("--tree", default="/etc/pve")
    parser.add_argument("--corosync", action="append")
    args = parser.parse_args()
    if any(os.path.exists(path) for path in args.corosync or ["/etc/pve/corosync.conf", "/etc/corosync/corosync.conf"]):
        json.dump({"baseline": "kept" if os.path.isdir(args.dir) else "missing"}, sys.stdout)
        return

    fresh, old = args.dir + ".new", args.dir + ".old"
    for left in (fresh, old):
        shutil.rmtree(left, ignore_errors=True)
    os.umask(0o077)
    os.mkdir(fresh, 0o700)
    # sqlite's own backup reads one consistent state while pmxcfs keeps the database open.
    source = sqlite3.connect("file:%s?mode=ro" % args.database, uri=True)
    copy = sqlite3.connect(os.path.join(fresh, "config.db"))
    source.backup(copy)
    copy.close()
    source.close()
    # The dot files at the top of /etc/pve are the file system's own live state, not configuration.
    shutil.copytree(
        args.tree,
        os.path.join(fresh, "etc-pve"),
        symlinks=True,
        ignore=lambda folder, names: [name for name in names if folder == args.tree and name.startswith(".")],
    )
    storages = subprocess.run(["pvesh", "get", "/storage", "--output-format", "json"], capture_output=True, text=True, check=True)
    json.loads(storages.stdout)
    with open(os.path.join(fresh, "storage.json"), "w") as handle:
        handle.write(storages.stdout)
    if os.path.isdir(args.dir):
        os.rename(args.dir, old)
    os.rename(fresh, args.dir)
    shutil.rmtree(old, ignore_errors=True)
    json.dump({"baseline": "saved"}, sys.stdout)


if __name__ == "__main__":
    main()
