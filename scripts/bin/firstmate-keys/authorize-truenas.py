# Adds one restricted key line to a TrueNAS account through the middleware, which owns authorized_keys and
# overwrites a direct edit. The caller sets account, line and marker above this text.
# Exit 3 means TrueNAS has no such account.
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
    return users[0]['id'], (users[0].get('sshpubkey') or '').splitlines()


user_id, lines = saved()
mine = [entry for entry in lines if entry.split()[-1:] == [marker]]
if mine == [line]:
    print('PRESENT')
    sys.exit(0)
kept = [entry for entry in lines if entry.split()[-1:] != [marker]] + [line]
call('user.update', str(user_id), json.dumps({'sshpubkey': '\n'.join(kept) + '\n'}))
if line not in saved()[1]:
    sys.exit(1)
print('ADDED')
