#!/usr/bin/env python3
"""Keeps a DHCP Proxmox VE host's name and DNS right after the bridge gets its address.

Proxmox needs the host name to resolve to the host's own address, so /etc/hosts
must follow the lease. The DHCP server's DNS must not replace the resolvers this
host is set up with. ifupdown2 runs this from a `post-up` line of the bridge
(src/deploy/templates/interfaces.j2) on every boot and every `ifreload`, and the
network task runs it once after changing the interfaces file.

    pve-host-network.py refresh --bridge vmbr0 --domain example.org \
        --nameserver 1.1.1.1 --nameserver 8.8.8.8

It prints "changed" when it rewrote a file and "unchanged" when it did not, and
exits 0 either way. It exits 1 when the bridge has no IPv4 address.
"""

import argparse
import json
import os
import socket
import subprocess
import sys

HOSTS_FILE = "/etc/hosts"
RESOLV_FILE = "/etc/resolv.conf"

HEADER = "# Managed by apps/pve (home-ops): pve-host-network.py. Edits are overwritten.\n"


def short_hostname(hostname):
    return hostname.split(".", 1)[0]


def render_hosts(address, hostname, domain):
    """The /etc/hosts of a Proxmox host: the host name resolves to its address."""
    short = short_hostname(hostname)
    names = f"{short}.{domain} {short}" if domain else short
    return (
        HEADER
        + "127.0.0.1 localhost.localdomain localhost\n"
        + f"{address} {names}\n"
        + "\n"
        + "# The following lines are desirable for IPv6 capable hosts\n"
        + "::1     ip6-localhost ip6-loopback\n"
        + "fe00::0 ip6-localnet\n"
        + "ff00::0 ip6-mcastprefix\n"
        + "ff02::1 ip6-allnodes\n"
        + "ff02::2 ip6-allrouters\n"
        + "ff02::3 ip6-allhosts\n"
    )


def render_resolv(nameservers, domain):
    lines = [HEADER.rstrip("\n")]
    if domain:
        lines.append(f"search {domain}")
    lines.extend(f"nameserver {server}" for server in nameservers)
    return "\n".join(lines) + "\n"


def bridge_address(ip_json):
    """The first global IPv4 address in `ip -j -4 addr show dev <bridge>` output, or None."""
    for interface in json.loads(ip_json or "[]"):
        for info in interface.get("addr_info", []):
            if info.get("family") == "inet" and info.get("scope") == "global":
                return info.get("local")
    return None


def write_if_different(path, content):
    try:
        with open(path, encoding="utf-8") as handle:
            if handle.read() == content:
                return False
    except FileNotFoundError:
        pass
    # /etc/resolv.conf can be a symlink; write through it rather than replacing it.
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(content)
    return True


def refresh_certificates():
    """Reissue the node certificate for the new address. Best effort: the PVE services are not up early in boot."""
    for command in (["pvecm", "updatecerts", "--force"], ["systemctl", "try-restart", "pveproxy", "pvedaemon"]):
        try:
            subprocess.run(command, check=False, timeout=120, capture_output=True)
        except (OSError, subprocess.SubprocessError):
            pass


def refresh(args):
    ip_json = subprocess.run(
        ["ip", "-j", "-4", "addr", "show", "dev", args.bridge],
        check=False,
        capture_output=True,
        text=True,
    ).stdout
    address = bridge_address(ip_json)
    if not address:
        print(f"{args.bridge} has no IPv4 address yet", file=sys.stderr)
        return 1

    hosts_changed = write_if_different(
        args.hosts_file, render_hosts(address, socket.gethostname(), args.domain)
    )
    resolv_changed = write_if_different(
        args.resolv_file, render_resolv(args.nameserver, args.domain)
    )
    if hosts_changed and not args.no_certificates:
        refresh_certificates()
    print("changed" if hosts_changed or resolv_changed else "unchanged")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    refresh_parser = commands.add_parser("refresh")
    refresh_parser.add_argument("--bridge", required=True)
    refresh_parser.add_argument("--domain", default="")
    refresh_parser.add_argument("--nameserver", action="append", required=True)
    refresh_parser.add_argument("--hosts-file", default=HOSTS_FILE)
    refresh_parser.add_argument("--resolv-file", default=RESOLV_FILE)
    refresh_parser.add_argument("--no-certificates", action="store_true")
    args = parser.parse_args(argv)
    return refresh(args)


if __name__ == "__main__":
    sys.exit(main())
