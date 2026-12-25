#!/usr/bin/python3
"""Runs `pvecm qdevice setup` with every SSH connection it makes held to a saved host key.

pvecm starts ssh-copy-id, ssh and scp to the witness and /usr/bin/ssh to every member, the latter
under the member's name (HostKeyAlias) and with the member's own known_hosts file. It takes no
option for any of them, so the keys are written as an ssh_config drop-in for the time of the setup:
for each address only the saved key counts, no recorded key of another machine is read, and no shared
connection is reused. Each connection is then tried in the form pvecm uses; one that does not follow
the drop-in or does not log in stops the setup before it starts.

It is one process on the node, so the drop-in is removed here even when the controller is gone. The
settings arrive as one JSON object on standard input: `witness` {address, key}, `members`
[{name, address, key}], `config_dir`, `nodes_dir`, `member_ssh` and `timeout`. Prints `ok` and a `message`.
"""
import json
import os
import re
import signal
import subprocess
import sys

DROP_IN = "00-home-ops-cluster-setup.conf"
# An RSA host key signs with these; `ssh-rsa` alone names the SHA-1 signature ssh no longer accepts.
RSA_ALGORITHMS = "rsa-sha2-512,rsa-sha2-256"


class Refused(Exception):
    pass


def algorithms(key):
    kind = key.split()[0]
    return RSA_ALGORITHMS if kind == "ssh-rsa" else kind


def pins(address, key):
    """The ssh_config settings that make `key` the only host key accepted for `address`."""
    return {
        "StrictHostKeyChecking": "yes",
        "HostKeyAlgorithms": algorithms(key),
        "KnownHostsCommand": "/bin/echo %H " + key,
        "UserKnownHostsFile": "/dev/null",
        "GlobalKnownHostsFile": "/dev/null",
        "VerifyHostKeyDNS": "no",
        "UpdateHostKeys": "no",
        "ControlMaster": "no",
        "ControlPath": "none",
    }


def block(address, key):
    return "Host %s\n%s" % (address, "".join("    %s %s\n" % item for item in pins(address, key).items()))


def member_command(ssh, member, nodes_dir):
    """The ssh pvecm starts for one member (PVE::SSHInfo::ssh_info_to_command)."""
    return [
        ssh, "-e", "none", "-o", "BatchMode=yes", "-o", "HostKeyAlias=" + member["name"],
        "-o", "UserKnownHostsFile=%s/%s/ssh_known_hosts" % (nodes_dir, member["name"]),
        "-o", "GlobalKnownHostsFile=none", "root@" + member["address"],
    ]


def run(argv, timeout=30):
    return subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout, cwd="/")


def check_followed(argv, key, address):
    """Refuses unless ssh itself, asked with -G, resolves this command to the saved key and no shared connection."""
    shown = run([argv[0], "-G"] + argv[1:])
    settings = dict(line.split(" ", 1) for line in shown.stdout.splitlines() if " " in line)
    wanted = {
        "stricthostkeychecking": ("true", "yes"),
        "hostkeyalgorithms": (algorithms(key),),
        "knownhostscommand": ("/bin/echo %H " + key,),
        "globalknownhostsfile": ("/dev/null", "none"),
        "verifyhostkeydns": ("false", "no"),
    }
    # Only a command that names a member's own known_hosts file (check_recorded reads it) may read one.
    if not any(option.startswith("UserKnownHostsFile=") for option in argv):
        wanted["userknownhostsfile"] = ("/dev/null",)
    ok = (
        shown.returncode == 0
        and all(settings.get(name) in values for name, values in wanted.items())
        and settings.get("controlpath", "none") == "none"
    )
    if not ok:
        raise Refused("ssh to %s does not follow the saved host key, so another setting on this node outranks it" % address)


def check_recorded(member, nodes_dir):
    """pvecm also reads the member's own known_hosts file: a key of the saved key's type there must be the saved one."""
    path = "%s/%s/ssh_known_hosts" % (nodes_dir, member["name"])
    saved = member["key"].split()[:2]
    with open(path) as handle:
        recorded = re.findall(r"(\S+) (AAAA\S+)", handle.read())
    if any(kind == saved[0] and [kind, blob] != saved for kind, blob in recorded):
        raise Refused("%s records another %s host key for %s than the saved one" % (path, saved[0], member["name"]))


def check_login(argv, address):
    result = run(argv + ["true"])
    if result.returncode != 0:
        raise Refused("root's login from this node to %s failed: %s" % (address, result.stderr.strip()))


def setup(settings):
    witness, members, nodes_dir = settings["witness"], settings["members"], settings["nodes_dir"]
    drop_in = os.path.join(settings["config_dir"], DROP_IN)
    try:
        with open(drop_in, "w") as handle:
            handle.write("".join(block(host["address"], host["key"]) for host in [witness] + members))
        os.chmod(drop_in, 0o644)
        connections = [(["ssh", "-o", "BatchMode=yes", "-lroot", witness["address"]], witness)]
        connections += [(member_command(settings["member_ssh"], member, nodes_dir), member) for member in members]
        for member in members:
            check_recorded(member, nodes_dir)
        for argv, host in connections:
            check_followed(argv, host["key"], host["address"])
        for argv, host in connections:
            check_login(argv, host["address"])
        result = run(["pvecm", "qdevice", "setup", witness["address"]], settings["timeout"])
        if result.returncode != 0:
            raise Refused("pvecm qdevice setup failed with status %d: %s" % (result.returncode, (result.stdout + result.stderr).strip()[-2000:]))
    finally:
        if os.path.exists(drop_in):
            os.unlink(drop_in)


def main():
    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda *_: sys.exit(1))
    try:
        setup(json.load(sys.stdin))
    except (Refused, OSError, subprocess.TimeoutExpired) as error:
        json.dump({"ok": False, "message": str(error)}, sys.stdout)
        return
    json.dump({"ok": True, "message": ""}, sys.stdout)


if __name__ == "__main__":
    main()
