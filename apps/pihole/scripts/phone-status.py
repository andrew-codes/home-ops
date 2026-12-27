#!/usr/bin/env python3
import ipaddress
import os
import subprocess
import sys


def main():
    try:
        host = str(ipaddress.ip_address(os.environ['HOME_OPS_PIHOLE_HOST']))
        identity = os.environ['HOME_OPS_IDENTITY']
        known_hosts = os.environ['HOME_OPS_KNOWN_HOSTS']
        socket = os.environ['SSH_AUTH_SOCK']
        if not all(os.path.isabs(p) for p in (identity, known_hosts, socket)):
            return 1
        result = subprocess.run(
            ['/usr/bin/ssh', '-F', '/dev/null', '-i', identity,
             '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
             '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null',
             '-o', f'UserKnownHostsFile="{known_hosts}"',
             '-o', f'IdentityAgent="{socket}"', f'root@{host}',
             '/usr/bin/systemctl is-active --quiet pihole-FTL'],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
        )
        return 0 if result.returncode == 0 else 1
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired):
        return 1


if __name__ == '__main__':
    sys.exit(main())
