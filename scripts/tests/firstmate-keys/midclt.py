#!/usr/bin/python3
"""Stand-in TrueNAS middleware: user.query and user.update, which alone writes authorized_keys, and container.query."""
import json
import os
import sys

FOLDER = os.environ.get('MIDCLT_FOLDER', '/etc/stand-in')
STATE = f'{FOLDER}/midclt.json'
with open(STATE) as handle:
    state = json.load(handle)
method = sys.argv[2]
if method == 'container.query':
    name = json.loads(sys.argv[3])[0][2]
    print(json.dumps([found for found in state.get('containers', []) if found['name'] == name]))
elif method == 'user.query':
    name = json.loads(sys.argv[3])[0][2]
    print(json.dumps([user for user in state['users'] if user['username'] == name]))
elif method == 'user.update':
    if os.path.exists(f'{FOLDER}/refuse'):
        sys.exit('[EINVAL] user_update.sshpubkey: the key was not accepted')
    user = next(user for user in state['users'] if user['id'] == int(sys.argv[3]))
    user['sshpubkey'] = json.loads(sys.argv[4])['sshpubkey']
    # As a middleware that keeps what is new and drops the first login it was given, once or every time.
    drop = next((name for name in ('drop-once', 'drop-always') if os.path.exists(f'{FOLDER}/{name}')), None)
    if drop:
        user['sshpubkey'] = ''.join(user['sshpubkey'].splitlines(keepends=True)[1:])
    if drop == 'drop-once':
        os.remove(f'{FOLDER}/drop-once')
    with open(STATE, 'w') as handle:
        json.dump(state, handle)
    with open(user['home'] + '/.ssh/authorized_keys', 'w') as handle:
        handle.write(user['sshpubkey'])
    print('{}')
else:
    sys.exit(f'the stand-in has no method {method}')
