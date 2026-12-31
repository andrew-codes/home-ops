#!/usr/bin/python3 -I
"""Sign in to one machine with the key and host key its job was handed, and run `hostname`, which changes
nothing and is a command on every system the jobs reach. It names the fingerprint of the host key the machine
proved to hold, for a comparison with the record of another computer."""
import base64
import hashlib
import ipaddress
import os
import subprocess
import sys


def main():
    machine = sys.argv[1]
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
             '-o', f'IdentityAgent="{socket}"', '-l', user, host, 'hostname'],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=40,
        )
        # The job's file holds one key, so a sign-in took that one.
        with open(known_hosts) as file:
            _, _, key = file.read().split()
        digest = base64.b64encode(hashlib.sha256(base64.b64decode(key)).digest()).decode().rstrip('=')
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        print(f'FAIL  {machine}: {type(error).__name__}')
        return 1
    if result.returncode or not result.stdout.strip():
        print(f'FAIL  {machine}: ssh ended with status {result.returncode}')
        return 1
    print(f'PASS  {machine}: signed in as its key allows. Its host key is SHA256:{digest}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
