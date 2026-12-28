# Makes the given lines a TrueNAS account's only marked lines through the middleware, which owns authorized_keys
# and overwrites a direct edit. The caller sets account, line and marker above this text. line holds the wanted
# lines, one for an install and any number to put back what was there. With mode 'read', nothing is written and
# each marked line is printed after WAS. Exit 3 means TrueNAS has no such account, and 4 that the old keys could
# not be put back.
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


def same(text, wanted):
    """Whether the middleware holds exactly these keys, whatever it does with blank lines and the last newline."""
    return [entry for entry in text.splitlines() if entry.strip()] == [entry for entry in wanted if entry.strip()]


user_id, before = saved()
lines = before.splitlines()
mine = [entry for entry in lines if entry.split()[-1:] == [marker]]
wanted = [entry for entry in line.split('\n') if entry]
if globals().get('mode') == 'read':
    print(''.join(f'WAS {entry}\n' for entry in mine) + 'READ')
    sys.exit(0)
if mine == wanted:
    print('PRESENT')
    sys.exit(0)
kept = [entry for entry in lines if entry.split()[-1:] != [marker]] + wanted
try:
    store(''.join(f'{entry}\n' for entry in kept))
    taken = same(saved()[1], kept)
except subprocess.CalledProcessError:
    taken = False
if not taken:
    try:
        if not same(saved()[1], lines):
            store(before)
        if not same(saved()[1], lines):
            sys.exit(4)
    except subprocess.CalledProcessError:
        sys.exit(4)
    sys.exit(1)
print('ADDED')
