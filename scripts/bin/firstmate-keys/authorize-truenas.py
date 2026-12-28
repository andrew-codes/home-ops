# Adds one restricted key line to a TrueNAS account through the middleware, which owns authorized_keys and
# overwrites a direct edit. The caller sets account, line and marker above this text.
# Exit 3 means TrueNAS has no such account, and 4 that the old keys could not be put back.
import json
import subprocess
import sys


def call(*words):
    done = subprocess.run(['midclt', 'call', *words], check=True, capture_output=True, text=True)
    return json.loads(done.stdout or 'null')


def saved():
    users = call('user.query', json.dumps([['username', '=', account]]))
    if not users:
        sys.exit(3)
    return users[0]['id'], users[0].get('sshpubkey') or ''


def store(keys):
    call('user.update', str(user_id), json.dumps({'sshpubkey': keys}))


user_id, before = saved()
lines = before.splitlines()
mine = [entry for entry in lines if entry.split()[-1:] == [marker]]
if mine == [line]:
    print('PRESENT')
    sys.exit(0)
kept = [entry for entry in lines if entry.split()[-1:] != [marker]] + [line]
try:
    store('\n'.join(kept) + '\n')
    taken = line in saved()[1].splitlines()
except subprocess.CalledProcessError:
    taken = False
if not taken:
    try:
        if saved()[1] != before:
            store(before)
        if saved()[1] != before:
            sys.exit(4)
    except subprocess.CalledProcessError:
        sys.exit(4)
    sys.exit(1)
print('ADDED')
