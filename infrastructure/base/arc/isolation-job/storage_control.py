#!/usr/bin/env python3
"""One storage control from k8s-main for resources/windows-ci's probe.

It signs in as k8s-main's storage-check account, whose key runs one installed command and no
other (scripts/bin/set-up-firstmate-keys), over the CI network isolation job's SSH path.

Stdin is one JSON object: `address` and the fields that command takes, so that no address is an
argument. Stdout is the record and nothing else, and no failure names the host.
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import job


def main():
    request = json.load(sys.stdin)
    address = request.pop('address')
    login = [os.environ.get(name) for name in ('SSH_AUTH_SOCK', 'HOME_OPS_CONTROL_IDENTITY', 'HOME_OPS_KNOWN_HOSTS')]
    if not all(login):
        raise job.Stop('The storage control needs the login of the windows-ci:probe job')
    # The server runs its own command; these words are not read there.
    args = job.ssh_command(address, 'storage-check', *login, user='storage-check')
    sys.stdout.buffer.write(job.reply(args, request, 'result'))


if __name__ == '__main__':
    try:
        main()
    except (job.Stop, OSError, ValueError, KeyError, TypeError) as error:
        print(error if isinstance(error, job.Stop) else 'The storage control request is invalid', file=sys.stderr)
        sys.exit(1)
