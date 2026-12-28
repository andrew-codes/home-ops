#!/usr/bin/env python3
"""Reports the network ports of pve-next to the storage bridge tasks.

Read-only. It reads sysfs, the interfaces files and `ip -j` (all four are arguments so a
test can point them at fake input) and prints one JSON document of facts, with no
verdict:

  nics                    every physical port: name, mac, operstate, carrier (true,
                          false, or null when the kernel cannot say), negotiated speed
                          in Mbit/s (null with no link), the bridge or bond it is a port
                          of right now (master), its addresses, and every bridge the
                          interfaces files configure it as a port of (configured_in;
                          null with --regular-file, which leaves those files unread)
  bridges                 every bridge: its physical_ports right now (entries with a
                          `device` link), its other_ports (guest taps, veths, bridges)
                          and its addresses
  default_route_interface the interface that holds the default route
  regular_file_text       only with --regular-file: the text of that file, or null when the
                          path is not itself a regular file or cannot be read

The decisions made from these facts (is this port free, is the bridge right, is the link
up) live in tasks/storage-bridge.yml and tasks/storage-verify.yml. Nothing here is
hardcoded to one NIC: the captain reads the report to choose it (nx run pve:probe-storage).
"""

import argparse
import glob
import json
import os
import re
import stat
import subprocess
import sys


def read(path):
    """The stripped text of a sysfs file, or None when it is not there or the kernel refuses (no carrier)."""
    try:
        with open(path) as handle:
            return handle.read().strip()
    except OSError:
        return None


def ip_json(arguments, saved):
    """The parsed output of `ip -j <arguments>`, or of the saved answer a test passes."""
    if saved:
        with open(saved) as handle:
            return json.load(handle)
    try:
        result = subprocess.run(
            ["ip", "-j", *arguments], capture_output=True, text=True, timeout=10
        )
    except (OSError, subprocess.SubprocessError):
        return []
    try:
        return json.loads(result.stdout or "[]")
    except ValueError:
        return []


def bridge_ports_configured(interfaces_files):
    """Which bridge each interfaces file lists a port under: {port: [bridge, ...]}."""
    configured = {}
    for path in interfaces_files:
        # Opening a FIFO or a device named like an interfaces file would block; only files are read.
        if not os.path.isfile(path):
            continue
        try:
            with open(path) as handle:
                lines = handle.read().splitlines()
        except OSError:
            continue
        stanza = None
        for line in lines:
            match = re.match(r"^\s*iface\s+(\S+)", line)
            if match:
                stanza = match.group(1)
                continue
            match = re.match(r"^\s*bridge[-_]ports\s+(.+)$", line)
            if match and stanza:
                for port in match.group(1).split():
                    if port != "none":
                        configured.setdefault(port, []).append(stanza)
    return configured


def regular_file_text(path):
    """The text of `path` when it is itself a regular file, else None. It never waits.

    An O_PATH handle holds whatever is at the path, a link itself included, without opening it,
    so a FIFO or a device never notices. The file is read through that handle because something
    else can take the path after the type is read. macOS, where only the tests run this, has no
    O_PATH; O_NONBLOCK keeps the open of a FIFO from waiting there.
    """
    try:
        held = os.open(path, os.O_NOFOLLOW | getattr(os, "O_PATH", os.O_NONBLOCK))
        try:
            if not stat.S_ISREG(os.fstat(held).st_mode):
                return None
            with open(f"/dev/fd/{held}", "rb") as handle:
                return handle.read().decode("utf-8", "replace")
        finally:
            os.close(held)
    except OSError:
        return None


def addresses_of(entry):
    return [
        f"{a['local']}/{a['prefixlen']}"
        for a in entry.get("addr_info", [])
        if a.get("family") == "inet" and "local" in a and "prefixlen" in a
    ]


def probe(sys_net, interfaces_files, addr_json, route_json):
    addresses = {e["ifname"]: addresses_of(e) for e in ip_json(["addr", "show"], addr_json)}
    configured = None if interfaces_files is None else bridge_ports_configured(interfaces_files)
    nics = []
    bridges = []
    for name in sorted(os.listdir(sys_net)):
        base = os.path.join(sys_net, name)
        if os.path.isdir(os.path.join(base, "bridge")):
            ports = sorted(os.listdir(os.path.join(base, "brif"))) if os.path.isdir(
                os.path.join(base, "brif")
            ) else []
            # Only physical ports decide whether a bridge is free or right: a running guest's tap
            # joins and leaves the bridge on its own and says nothing about the host's wiring.
            bridges.append(
                {
                    "name": name,
                    "physical_ports": [p for p in ports if os.path.exists(os.path.join(sys_net, p, "device"))],
                    "other_ports": [p for p in ports if not os.path.exists(os.path.join(sys_net, p, "device"))],
                    "addresses": addresses.get(name, []),
                }
            )
            continue
        # A physical port has a `device` link to its PCI or USB parent; bridges, taps and veths do not.
        if not os.path.exists(os.path.join(base, "device")):
            continue
        carrier = read(os.path.join(base, "carrier"))
        speed = read(os.path.join(base, "speed"))
        master = os.path.realpath(os.path.join(base, "master")) if os.path.islink(
            os.path.join(base, "master")
        ) else None
        nics.append(
            {
                "name": name,
                "mac": read(os.path.join(base, "address")),
                # The chip's PCI ids: the storage guard repairs one chip only (storage-guard.py).
                "pci_vendor": read(os.path.join(base, "device", "vendor")),
                "pci_device": read(os.path.join(base, "device", "device")),
                "operstate": read(os.path.join(base, "operstate")),
                "carrier": None if carrier is None else carrier == "1",
                "speed_mbps": int(speed) if speed and speed.lstrip("-").isdigit() and int(speed) > 0 else None,
                "master": os.path.basename(master) if master else None,
                "addresses": addresses.get(name, []),
                "configured_in": None if configured is None else configured.get(name, []),
            }
        )
    default = next((r.get("dev") for r in ip_json(["route", "show", "default"], route_json)), None)
    return {"nics": nics, "bridges": bridges, "default_route_interface": default}


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--sys-net", default="/sys/class/net")
    parser.add_argument(
        "--interfaces-file",
        action="append",
        default=None,
        help="an interfaces file to read; repeat. Default: /etc/network/interfaces and /etc/network/interfaces.d/*",
    )
    parser.add_argument(
        "--regular-file",
        help="report the text of this one file and read no interfaces file",
    )
    parser.add_argument("--addr-json", help="a saved `ip -j addr show`, for tests")
    parser.add_argument("--route-json", help="a saved `ip -j route show default`, for tests")
    arguments = parser.parse_args(argv)
    if arguments.regular_file:
        files = None
    else:
        files = arguments.interfaces_file or [
            "/etc/network/interfaces",
            *sorted(glob.glob("/etc/network/interfaces.d/*")),
        ]
    facts = probe(arguments.sys_net, files, arguments.addr_json, arguments.route_json)
    if arguments.regular_file:
        facts["regular_file_text"] = regular_file_text(arguments.regular_file)
    json.dump(facts, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main(sys.argv[1:])
