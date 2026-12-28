#!/usr/bin/python3
"""Stand-in qm and pct. The guest agent is a root SSH channel to the guest's container with its own key."""
import json
import os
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


if words[0] == 'status':
    print(f"status: {guest(words[1])['status']}")
elif words[0] == 'listsnapshot':
    for name in guest(words[1]).get('snapshots', []):
        print(f'`-> {name}  2026-11-01 10:00:00  clean state')
    print(' `-> current  You are here!')
elif tool == 'qm' and words[:2] == ['guest', 'exec']:
    found, command = guest(words[2]), words[words.index('--') + 1:]
    data = sys.stdin.buffer.read() if '--pass-stdin' in words else b''
    done = inside(found, command, data)
    print(json.dumps({'exitcode': done.returncode, 'exited': 1, 'out-data': done.stdout.decode(),
                      'err-data': done.stderr.decode()}))
elif tool == 'pct' and words[0] == 'exec':
    done = inside(guest(words[1]), words[words.index('--') + 1:], sys.stdin.buffer.read())
    sys.stdout.buffer.write(done.stdout)
    sys.stderr.buffer.write(done.stderr)
    sys.exit(done.returncode)
else:
    sys.exit(f'the stand-in has no {tool} {words}')
