#!/usr/bin/python3
"""Joins this node to a cluster with `pvecm add`.

The settings arrive as one JSON object on standard input: hostname, fingerprint, password, link0
and an optional timeout. Ansible hands them over through a pipelined, no_log task, so they are in
no argument of that task and in no file it stages. `pvecm add` reads the root password of the
cluster's node from its own standard input, so the password is in no argument list either, here
or on the node. It always prints one JSON object, ok and a message with the password removed, so the play can
show why a join failed outside the no_log task that carries the password.
"""
import json
import subprocess
import sys



def report(ok, message=""):
    json.dump({"ok": ok, "message": message}, sys.stdout)
    sys.exit(0)


settings = json.load(sys.stdin)
for key in ("hostname", "fingerprint", "password", "link0"):
    if not settings.get(key):
        report(False, "the join setting %s is missing" % key)
timeout = int(settings.get("timeout") or 300)
try:
    result = subprocess.run(
        [
            "pvecm", "add", settings["hostname"],
            "--fingerprint", settings["fingerprint"],
            "--link0", settings["link0"],
        ],
        input=settings["password"] + "\n",
        capture_output=True,
        text=True,
        # pvecm add waits inside the command for the node to become quorate, so a wait loop
        # after it cannot bound a hung join.
        timeout=timeout,
    )
except subprocess.TimeoutExpired:
    report(False, "pvecm add did not return in %d seconds. The node may already be partly in the cluster." % timeout)
if result.returncode != 0:
    message = (result.stderr or result.stdout).replace(settings["password"], "***").strip()
    report(False, "pvecm add failed with status %d: %s" % (result.returncode, message))
report(True)
