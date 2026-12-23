#!/usr/bin/python3
"""Gives one node of the cluster a number of quorum votes, the way the Proxmox documentation edits corosync.conf.

It copies the cluster's corosync.conf to corosync.conf.new, sets quorum_votes of the named
node, raises config_version by one and moves the copy over the original, so the cluster
accepts it. A node that already has the votes is left alone. Prints "changed" or "unchanged".
"""
import argparse
import os
import re
import sys

parser = argparse.ArgumentParser()
parser.add_argument("--file", default="/etc/pve/corosync.conf")
parser.add_argument("--node", required=True)
parser.add_argument("--votes", type=int, required=True)
args = parser.parse_args()

text = open(args.file).read()
blocks = list(re.finditer(r"node\s*\{(.*?)\}", text, re.S))
chosen = [b for b in blocks if re.search(r"^\s*name:\s*%s\s*$" % re.escape(args.node), b.group(1), re.M)]
if len(chosen) != 1:
    sys.exit("corosync.conf lists %d nodes named %s, not one" % (len(chosen), args.node))
block = chosen[0].group(1)
current = re.search(r"^(\s*)quorum_votes:\s*(\d+)\s*$", block, re.M)
if current and int(current.group(2)) == args.votes:
    print("unchanged")
    sys.exit(0)
if current:
    new_block = block[: current.start()] + "%squorum_votes: %d" % (current.group(1), args.votes) + block[current.end():]
else:
    new_block = block.rstrip() + "\n    quorum_votes: %d\n  " % args.votes
text = text[: chosen[0].start(1)] + new_block + text[chosen[0].end(1):]
version = re.search(r"^(\s*config_version:\s*)(\d+)", text, re.M)
if not version:
    sys.exit("corosync.conf has no config_version")
text = text[: version.start()] + version.group(1) + str(int(version.group(2)) + 1) + text[version.end():]
staged = args.file + ".new"
with open(staged, "w") as handle:
    handle.write(text)
# pmxcfs takes a rename, which is what the Proxmox documentation does with mv.
os.replace(staged, args.file)
print("changed")
