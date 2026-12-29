#!/usr/bin/python3
"""Stand-in qm and pct. The guest agent is a root SSH channel to the guest's container with its own key."""
import json
import os
import re
import shlex
import subprocess
import sys

tool = os.path.basename(sys.argv[0])
words = sys.argv[1:]
with open('/etc/stand-in/guests.json') as handle:
    guests = json.load(handle)


def guest(vmid):
    found = guests.get(vmid)
    if not found or found['tool'] != tool:
        sys.exit(f"Configuration file 'nodes/pve/{vmid}.conf' does not exist")
    return found


def inside(found, command, data):
    return subprocess.run(['ssh', '-i', '/etc/stand-in/channel', '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
                           '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null',
                           '-o', 'LogLevel=ERROR', f"root@{found['host']}", shlex.join(command)],
                          input=data, capture_output=True)


def lost(vmid, script):
    """Whether this answer is lost. The guest's file names what to lose: `read` or `write` once, `every-read` or
    `every-write` each time."""
    path = f'/etc/stand-in/lose-{vmid}'
    if not os.path.exists(path) or 'Makes the given lines' not in script:
        return False
    # Only an assignment at the start of a line: authorize.ps1's own comment holds the same words.
    kind = 'read' if re.search(r"(?m)^\$?mode ?= ?'read'", script) else 'write'
    with open(path) as handle:
        wanted = handle.read().split()
    if f'every-{kind}' in wanted:
        return True
    if kind not in wanted:
        return False
    wanted.remove(kind)
    with open(path, 'w') as handle:
        handle.write(' '.join(wanted))
    return True


if words[0] == 'status':
    print(f"status: {guest(words[1])['status']}")
elif words[0] == 'listsnapshot':
    for name in guest(words[1]).get('snapshots', []):
        print(f'`-> {name}  2026-11-01 10:00:00  clean state')
    print(' `-> current  You are here!')
elif tool == 'qm' and words[:2] == ['guest', 'exec']:
    found, command = guest(words[2]), words[words.index('--') + 1:]
    data = sys.stdin.buffer.read() if '--pass-stdin' in words else b''
    # The agent runs as a service with no User=, so what it starts on Linux has no HOME, unlike an ssh login.
    done = inside(found, ['env', '-u', 'HOME', *command] if command[0] == 'sh' else command, data)
    if lost(words[2], data.decode(errors='replace')):
        # The script has run; only its answer is gone, as qm says it.
        print(f"VM {words[2]} qga command 'guest-exec-status' failed - got timeout", file=sys.stderr)
        sys.exit(255)
    print(json.dumps({'exitcode': done.returncode, 'exited': 1, 'out-data': done.stdout.decode(),
                      'err-data': done.stderr.decode()}))
elif tool == 'pct' and words[0] == 'exec':
    done = inside(guest(words[1]), words[words.index('--') + 1:], sys.stdin.buffer.read())
    sys.stdout.buffer.write(done.stdout)
    sys.stderr.buffer.write(done.stderr)
    sys.exit(done.returncode)
else:
    sys.exit(f'the stand-in has no {tool} {words}')
