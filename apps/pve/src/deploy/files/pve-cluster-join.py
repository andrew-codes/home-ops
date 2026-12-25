#!/usr/bin/python3
"""Joins this node to a cluster with `pvecm add`.

The settings arrive as one JSON object on standard input: hostname, fingerprint, password, link0 and
timeout. Ansible hands them over through a pipelined, no_log task, and pvecm reads the root
password of the cluster's node from its own standard input, so the password is in no argument list
and no file, here or on the node. Prints one JSON object, `ok` and a `message` with the password
removed, so the play can show why a join failed outside the task that carries the password.
"""
import json
import subprocess
import sys

# pvecm add runs in a worker and exits 0 when that worker aborts, so its last line is the answer.
SUCCESS = "successfully added node"


def main():
    settings = json.load(sys.stdin)
    try:
        result = subprocess.run(
            ["pvecm", "add", settings["hostname"], "--fingerprint", settings["fingerprint"], "--link0", settings["link0"]],
            input=settings["password"] + "\n",
            capture_output=True,
            text=True,
            # pvecm waits for quorum itself, without a limit of its own.
            timeout=settings["timeout"],
            # pvecm refuses to run inside /etc/pve, which a join unmounts.
            cwd="/",
        )
    except subprocess.TimeoutExpired:
        json.dump({"ok": False, "message": "pvecm add did not return in %d seconds." % settings["timeout"]}, sys.stdout)
        return
    ok = result.returncode == 0 and SUCCESS in result.stdout
    said = "" if ok else (result.stdout + result.stderr).replace(settings["password"], "***").strip()
    json.dump({"ok": ok, "message": said}, sys.stdout)


if __name__ == "__main__":
    main()
