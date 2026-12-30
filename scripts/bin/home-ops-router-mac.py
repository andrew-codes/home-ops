#!/usr/bin/python3 -I
"""Read the router's MAC address on the CI network from k8s-ci, which is on that network. Changes nothing:
it pings the router and reads the neighbor table."""
import ipaddress
import os
import re
import subprocess
import sys

# The router's address on the CI network (resources/windows-ci/scripts/vm.ts).
ROUTER = '192.168.50.1'


def main():
    try:
        host = str(ipaddress.ip_address(os.environ['HOME_OPS_CHECK_HOST']))
        user = os.environ['HOME_OPS_CHECK_USER']
        identity = os.environ['HOME_OPS_IDENTITY']
        known_hosts = os.environ['HOME_OPS_KNOWN_HOSTS']
        socket = os.environ['SSH_AUTH_SOCK']
        if not all(os.path.isabs(path) for path in (identity, known_hosts, socket)):
            raise ValueError('a file path is not absolute')
        result = subprocess.run(
            ['/usr/bin/ssh', '-F', '/dev/null', '-i', identity,
             '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
             '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null',
             '-o', f'UserKnownHostsFile="{known_hosts}"', '-o', 'ConnectTimeout=20',
             '-o', f'IdentityAgent="{socket}"', '-l', user, host,
             f'ping -c1 -W2 {ROUTER} >/dev/null; ip neigh show {ROUTER}'],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
        )
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        print(f'FAIL  router MAC: {type(error).__name__}')
        return 1
    found = set(re.findall(r'\blladdr ((?:[0-9a-f]{2}:){5}[0-9a-f]{2})\b', result.stdout.decode(errors='replace')))
    if result.returncode or len(found) != 1:
        print(f'FAIL  router MAC: ssh ended with status {result.returncode}, {len(found)} addresses found')
        return 1
    print(f'ROUTER_MAC={found.pop()}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
