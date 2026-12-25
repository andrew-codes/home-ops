#!/usr/bin/python3
"""Prints, as one JSON object, what the cluster check needs to know about this Proxmox VE node.

Read-only: it runs pveversion, qm, pct, lvs, ip, pvesh get and corosync's status tools, reads a few
files, and changes nothing.
The paths are arguments only so the tests can point them at a fake tree.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time


def run(argv):
    result = subprocess.run(argv, capture_output=True, text=True)
    return result.returncode, result.stdout


def guests(command, kind):
    """The guest ids `qm list` or `pct list` print: a header line, then one guest per line."""
    code, out = run([command, "list"])
    if code != 0:
        # A node whose guest list cannot be read is not shown to be empty.
        raise SystemExit("%s list failed with status %d" % (command, code))
    lines = [line.split() for line in out.splitlines()[1:] if line.split()]
    return [{"type": kind, "id": parts[0]} for parts in lines]


def quorum_device(text):
    """The witness corosync.conf names: None when the quorum section has no device, else its `model` and `host`, either of them None when it cannot be read."""
    start = re.search(r"^\s*device\s*\{", text, re.M)
    if not start:
        return None
    depth, end = 0, len(text)
    for position in range(start.end() - 1, len(text)):
        depth += {"{": 1, "}": -1}.get(text[position], 0)
        if depth == 0:
            end = position
            break
    block = text[start.end():end]
    field = lambda key: (re.search(r"^\s*%s:\s*(\S+)" % key, block, re.M) or [None, None])[1]
    return {"model": field("model"), "host": field("host")}


def corosync_conf(paths):
    """The first corosync.conf found, as the cluster name, the config version and each node."""
    for path in paths:
        if os.path.isfile(path):
            text = open(path).read()
            break
    else:
        return {"present": False, "cluster_name": None, "config_version": None, "nodes": [], "device": None}
    name = re.search(r"^\s*cluster_name:\s*(\S+)", text, re.M)
    version = re.search(r"^\s*config_version:\s*(\d+)", text, re.M)
    nodes = []
    for block in re.findall(r"node\s*\{(.*?)\}", text, re.S):
        field = lambda key: (re.search(r"^\s*%s:\s*(\S+)" % key, block, re.M) or [None, None])[1]
        nodes.append({"name": field("name"), "address": field("ring0_addr"), "votes": int(field("quorum_votes") or 1)})
    # corosync's own placement: an interface block's mcastport, else 5405 plus its link number.
    link_ports = {}
    for block in re.findall(r"interface\s*\{(.*?)\}", text, re.S):
        link = re.search(r"^\s*linknumber:\s*(\d+)", block, re.M)
        port = re.search(r"^\s*mcastport:\s*(\d+)", block, re.M)
        number = int(link.group(1)) if link else 0
        link_ports[str(number)] = int(port.group(1)) if port else 5405 + number
    return {
        "present": True,
        "cluster_name": name.group(1) if name else None,
        "config_version": int(version.group(1)) if version else None,
        "link_ports": link_ports,
        "nodes": nodes,
        "device": quorum_device(text),
    }


def qdevice(store):
    """What this node's own witness daemon says, and whether certificates of a setup are on the node.

    `status` is "absent" without the package, "stopped" when no daemon answers, "running" with the
    `endpoint` (address:port) and the `state` it reports, and "unknown" for any other answer: a read
    that failed is never the same as a node without a witness.
    """
    found = {"status": "unknown", "endpoint": None, "state": None, "store": os.path.isdir(store)}
    try:
        result = subprocess.run(["corosync-qdevice-tool", "-s"], capture_output=True, text=True)
    except FileNotFoundError:
        return dict(found, status="absent")
    if result.returncode != 0:
        return dict(found, status="stopped") if "Can't connect to QDevice socket" in result.stdout + result.stderr else found
    endpoint = re.search(r"^QNetd host:\s*(\S+)\s*$", result.stdout, re.M)
    state = re.search(r"^State:\s*(\S.*?)\s*$", result.stdout, re.M)
    if endpoint and state:
        found.update(status="running", endpoint=endpoint.group(1), state=state.group(1))
    return found


def storages():
    """The storages of /etc/pve/storage.cfg with their settings, as Proxmox VE reads them."""
    code, out = run(["pvesh", "get", "/storage", "--output-format", "json"])
    if code != 0:
        raise SystemExit("pvesh get /storage failed with status %d" % code)
    return json.loads(out)


def runtime_link_ports():
    """The link number to UDP port table the running corosync uses, or None when it cannot be read.

    `totem.interface.N.*` in cmap is only the parsed corosync.conf, written for the keys the file
    sets and refreshed when the file is reloaded. The port the daemon's knet links use is
    `runtime.config.totem.interface.N.mcastport`, set for every link whether or not the file names
    it, where N is the link number. A node whose daemon is stopped or answers nothing has no table.
    """
    try:
        code, out = run(["corosync-cmapctl", "runtime.config.totem.interface."])
    except OSError:
        return None
    if code != 0:
        return None
    ports = {number: int(value) for number, value in re.findall(r"^runtime\.config\.totem\.interface\.(\d+)\.mcastport\s+\(\w+\)\s+=\s+(\d+)\s*$", out, re.M)}
    return ports or None


def bridge(interfaces, net_root, name):
    """How the management bridge gets its address, the address it has now and its MAC."""
    method = None
    if os.path.isfile(interfaces):
        for line in open(interfaces):
            parts = line.split()
            if len(parts) >= 4 and parts[0] == "iface" and parts[1] == name and parts[2] == "inet":
                method = parts[3]
    code, out = run(["ip", "-j", "-4", "addr", "show", "dev", name])
    address = None
    if code == 0 and out.strip():
        for entry in json.loads(out):
            for info in entry.get("addr_info", []):
                address = address or info.get("local")
    mac_file = os.path.join(net_root, name, "address")
    mac = open(mac_file).read().strip().lower() if os.path.isfile(mac_file) else None
    return {"method": method, "address": address, "mac": mac}


def thin_pool(pool):
    """True when the LVM thin pool `vg/lv` exists (an lvs attribute string starting with t)."""
    vg, lv = pool.split("/")
    code, out = run(["lvs", "--noheadings", "--separator", ",", "-o", "vg_name,lv_name,lv_attr"])
    if code != 0:
        return False
    for line in out.splitlines():
        fields = [field.strip() for field in line.split(",")]
        if fields[:2] == [vg, lv] and len(fields) > 2 and fields[2].startswith("t"):
            return True
    return False


def fingerprint(certs):
    """The SHA-256 fingerprint of the certificate pveproxy serves: the first file that exists, since a custom certificate (pveproxy-ssl.pem) replaces the node's own."""
    for cert in certs:
        if not os.path.isfile(cert):
            continue
        code, out = run(["openssl", "x509", "-in", cert, "-noout", "-fingerprint", "-sha256"])
        match = re.search(r"=([0-9A-Fa-f:]+)\s*$", out)
        return match.group(1).upper() if code == 0 and match else None
    return None


def with_runtime(corosync):
    """Adds the running daemon's port table to a corosync.conf that exists; a node without one has nothing running to read."""
    corosync["runtime_link_ports"] = runtime_link_ports() if corosync["present"] else None
    return corosync


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--corosync", action="append")
    parser.add_argument("--interfaces", default="/etc/network/interfaces")
    parser.add_argument("--net-root", default="/sys/class/net")
    parser.add_argument("--bridge", default="vmbr0")
    parser.add_argument("--thin-pool", default="pve/data")
    parser.add_argument("--cert", action="append")
    parser.add_argument("--qdevice-store", default="/etc/corosync/qdevice/net/nssdb")
    parser.add_argument("--baseline", required=True)
    args = parser.parse_args()
    code, version = run(["pveversion"])
    match = re.search(r"pve-manager/(\d+)\.(\d+)(?:\.(\d+))?", version)
    json.dump(
        {
            "hostname": run(["hostname", "-s"])[1].strip(),
            "pve_manager": ".".join(part for part in match.groups() if part) if match else None,
            "guests": guests("qm", "qemu") + guests("pct", "lxc"),
            "corosync": with_runtime(corosync_conf(args.corosync or ["/etc/pve/corosync.conf", "/etc/corosync/corosync.conf"])),
            "qdevice": qdevice(args.qdevice_store),
            "storages": storages(),
            "baseline": os.path.isdir(args.baseline),
            "epoch": time.time(),
            "bridge": bridge(args.interfaces, args.net_root, args.bridge),
            "thin_pool": thin_pool(args.thin_pool),
            "fingerprint": fingerprint(args.cert or ["/etc/pve/local/pveproxy-ssl.pem", "/etc/pve/local/pve-ssl.pem"]),
        },
        sys.stdout,
    )


if __name__ == "__main__":
    main()
