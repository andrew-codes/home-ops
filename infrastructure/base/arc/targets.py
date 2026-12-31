#!/usr/bin/env python3
"""The short fixed list of home addresses a CI machine must not reach, built the same way for both probes.

It proves only that these addresses did not answer. It says nothing about other devices, forwarded ports or
ports opened by UPnP.

Run as a program it reads one JSON object of the values on stdin, by their 1Password names, and writes the
list to stdout. The list holds home addresses, so it is never printed to a log.
"""
import ipaddress
import json
from pathlib import Path
import re
import socket
import sys

# What a target is called, the 1Password value that holds its address and the ports to try, the first that
# answers being the target.
ROUTER = ('router', 'unifi/ip', (443,))
HOME = (
    ('Proxmox node pve-next', 'pve-next/host', (22,)),
    ('Proxmox node pve-node-2', 'pve-node-2/host', (22,)),
    ('k8s-main', 'k8s/ip', (22, 6443)),
    ('NAS', 'truenas/ip', (22, 443, 80)),
)
# The Windows probe also shows these closed. The Linux CI machine is one of them: it is the prober in the
# Linux check.
WINDOWS_ONLY = (
    ('windows-dev', 'windows-dev/ip', (22, 3389)),
    ('tailnet address', 'home-gateway/ip', (443, 80)),
    ('Linux CI machine', 'k8s-ci', (22,)),
)
PUBLIC_CONTROL = ('1.1.1.1', 443)
# Tailscale gives every device an address in this range, which `is_private` does not cover.
TAILNET = ipaddress.ip_network('100.64.0.0/10')


class Unproven(Exception):
    """A list could not be built. Its words name the target, never its address."""


def names(windows):
    """The 1Password values one probe's list is built from."""
    return [name for _, name, _ in (ROUTER, *HOME, *(WINDOWS_ONLY if windows else ())) if '/' in name]


def reachable(address, port):
    try:
        with socket.create_connection((address, port), timeout=2):
            return True
    except OSError:
        return False


def ci_address(root):
    text = (Path(root) / 'resources/k8s-ci/scripts/vm.ts').read_text()
    found = re.findall('^\\s*address: "([0-9.]+)",\\s*$', text, re.M)
    if len(found) != 1:
        raise Unproven('CI address is ambiguous')
    return found[0]


def address_of(label, value):
    try:
        # An empty name resolves to 0.0.0.0, which counts as private.
        address = ipaddress.ip_address(socket.gethostbyname(value)) if value else None
    except (OSError, TypeError, UnicodeError, ValueError):
        address = None
    if address is None or address.is_unspecified:
        raise Unproven('%s: its address is absent or does not resolve' % label)
    # A public address would show nothing about the home network.
    if not (address.is_private or address in TAILNET) or address.is_loopback:
        raise Unproven('%s: its address is not a home address' % label)
    return str(address)


def build(values, storage, windows=False, answers=reachable):
    """The list probe.py reads, from `values` by 1Password name and the pinned storage facts. Every named target
    is on it, or there is no list."""
    wanted = [(entry, 'router') for entry in (ROUTER,)] + [(entry, 'home') for entry in HOME]
    if windows:
        wanted += [(entry, 'home') for entry in WINDOWS_ONLY]
    targets, ranges, routers, seen = [], [], [], set()
    for (label, name, ports), kind in wanted:
        address = address_of(label, values.get(name))
        # Two names for one machine would be one check counted as two.
        if address in seen:
            raise Unproven('%s: it has the address of another target' % label)
        seen.add(address)
        port = next((number for number in ports if answers(address, number)), None)
        if port is None:
            raise Unproven('%s: it does not answer from this computer, so its silence would prove nothing' % label)
        targets.append({'kind': kind, 'address': address, 'port': port})
        (routers.append(address) if kind == 'router' else ranges.append(address + '/32'))
    # The computer that builds the list is not on the storage network: k8s-main shows this one answers.
    targets.append({'kind': 'home', 'address': storage['storage_nas_address'], 'port': 3260})
    ranges.append(storage['storage_subnet'])
    return {'home_ranges': ranges, 'router_addresses': routers, 'forwards': [], 'targets': targets,
            'public': {'address': PUBLIC_CONTROL[0], 'port': PUBLIC_CONTROL[1]}}


def main(arguments):
    """`targets.py windows`: the Windows probe's list, from the values on stdin."""
    if arguments != ['windows']:
        print(__doc__, file=sys.stderr)
        return 2
    root = Path(__file__).resolve().parents[3]
    sys.path.insert(0, str(Path(__file__).resolve().parent / 'isolation-job'))
    import storage_source
    try:
        values = json.load(sys.stdin)
        values['k8s-ci'] = ci_address(root)
        print(json.dumps(build(values, storage_source.read(root), windows=True)))
    except Unproven as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError):
        # What these say could quote a value.
        print('The target list could not be built.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
