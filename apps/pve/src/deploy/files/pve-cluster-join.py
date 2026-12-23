#!/usr/bin/python3
"""Joins this node to a cluster with `pvesh create /cluster/config/join`.

The settings arrive as one JSON object on standard input: hostname, fingerprint, password and
link0. Ansible hands them over through a pipelined, no_log task, so they are in no argument of
that task and in no file it stages. pvesh takes the password only as an argument, so it is in
the argument list of that one process, visible to local users of this node, until pvesh
returns. Nothing is printed: a failure carries pvesh's own message with the password removed.
"""
import json
import subprocess
import sys

settings = json.load(sys.stdin)
for key in ("hostname", "fingerprint", "password", "link0"):
    if not settings.get(key):
        sys.exit("the join setting %s is missing" % key)
result = subprocess.run(
    [
        "pvesh", "create", "/cluster/config/join",
        "--hostname", settings["hostname"],
        "--fingerprint", settings["fingerprint"],
        "--password", settings["password"],
        "--link0", settings["link0"],
    ],
    capture_output=True,
    text=True,
)
if result.returncode != 0:
    message = (result.stderr or result.stdout).replace(settings["password"], "***").strip()
    sys.exit("pvesh create /cluster/config/join failed with status %d: %s" % (result.returncode, message))
