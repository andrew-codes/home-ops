#!/usr/bin/python3 -I
"""Says which Backblaze application key each place uses, by the last four characters of its ID. Run by the job
`truenas:b2-key-ids` of scripts/bin/with-home-ops-secrets. It reads the NAS and the backup server over SSH and writes
nothing. Each machine reduces its own answer to names and ID endings, so no key leaves it."""
import ipaddress
import json
import os
import re
import subprocess
import sys

# What the machines run, on standard input. Each prints one line of JSON holding names and key ID endings alone,
# and on a failure only its type, since a message could quote what was read.
REMOTE = '''
import json, re, subprocess
def ending(value):
    # A field that holds something else than a key ID could hold a key.
    return value[-4:] if re.fullmatch('[0-9a-f]{12}|[0-9a-f]{25}', value) else None
def answer(*command):
    return json.loads(subprocess.check_output(command, stderr=subprocess.DEVNULL))
try:
    print(json.dumps(read()))
except Exception as error:
    raise SystemExit('FAIL %s' % type(error).__name__)
'''
NAS = '''
def read():
    def call(method):
        return answer('midclt', 'call', method)
    return {
        'credentials': [[c['name'], ending(c['provider']['account'])] for c in call('cloudsync.credentials.query')
                        if c['provider']['type'] == 'B2'],
        'tasks': [[what, task['description'], task['credentials']['name']]
                  for method, what in (('cloudsync.query', 'cloud sync task'), ('cloud_backup.query', 'cloud backup task'))
                  for task in call(method)],
    }
''' + REMOTE
PBS = '''
def read():
    found = answer('proxmox-backup-manager', 's3', 'endpoint', 'list', '--output-format', 'json')
    return {'endpoints': [[e['id'], ending(e['access-key'])] for e in found]}
''' + REMOTE
# The only error types a machine's FAIL line may name.
FAILURES = ('AttributeError', 'CalledProcessError', 'FileNotFoundError', 'IndexError', 'JSONDecodeError', 'KeyError',
            'PermissionError', 'TypeError', 'ValueError')
NAME = re.compile(r'[A-Za-z0-9 _./:()-]{0,120}')
# The 1Password fields that hold a key ID, by the variable the job's entry hands each one in.
SAVED = {'HOME_OPS_B2_TRUENAS_KEY_ID': 'truenas/b2-key-id', 'HOME_OPS_B2_VELERO_KEY_ID': 'velero/key-id',
         'HOME_OPS_B2_TERRAFORM_KEY_ID': 'terraform-state/key-id'}


def shown(name):
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ValueError
    return name


def key(ending):
    if ending is None:
        return 'not a Backblaze key ID'
    if not re.fullmatch('[0-9a-f]{4}', ending):
        raise ValueError
    return 'key ...' + ending


def nas_lines(found):
    return (['NAS credential "%s": %s' % (shown(name), key(ending)) for name, ending in found['credentials']]
            + ['NAS %s "%s": credential "%s"' % (shown(what), shown(task), shown(used))
               for what, task, used in found['tasks']])


def pbs_lines(found):
    return (['backup server S3 endpoint "%s": %s' % (shown(name), key(ending)) for name, ending in found['endpoints']]
            or ['backup server: no S3 endpoint'])


def read(machine, prefix, script, lines):
    """The machine's lines, or why there are none."""
    try:
        host = str(ipaddress.ip_address(os.environ[prefix + '_HOST']))
        # Proxmox names its users user@realm; ssh takes the account alone.
        user = os.environ[prefix + '_USER'].split('@')[0]
        identity = os.environ[prefix + '_IDENTITY']
        known_hosts = os.environ[prefix + '_KNOWN_HOSTS']
        socket = os.environ['SSH_AUTH_SOCK']
        result = subprocess.run(
            ['/usr/bin/ssh', '-F', '/dev/null', '-i', identity,
             '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
             '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null',
             '-o', f'UserKnownHostsFile="{known_hosts}"', '-o', 'ConnectTimeout=20',
             '-o', f'IdentityAgent="{socket}"', '-l', user, host, 'python3 -I -'],
            input=script.encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
        )
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired) as error:
        return 'FAIL  %s was not read: %s' % (machine, type(error).__name__), False
    if result.returncode:
        # The script's own FAIL line names the error's type; anything else ssh says is left out.
        said = result.stderr.decode(errors='replace').strip().splitlines()
        why = said[-1] if said and said[-1] in ['FAIL ' + one for one in FAILURES] else (
            'ssh ended with status %d' % result.returncode)
        return 'FAIL  %s was not read: %s' % (machine, why), False
    try:
        return '\n'.join(lines(json.loads(result.stdout))), True
    except (KeyError, TypeError, ValueError):
        return 'FAIL  %s was not read: its answer is not in the expected shape' % machine, False


def main():
    nas, nas_read = read('the NAS', 'HOME_OPS_CHECK', NAS, nas_lines)
    print(nas)
    pbs, pbs_read = read('the backup server', 'HOME_OPS_PBS', PBS, pbs_lines)
    print(pbs)
    for name, field in SAVED.items():
        value = os.environ[name].strip()
        ending = value[-4:] if re.fullmatch('[0-9a-f]{12}|[0-9a-f]{25}', value) else None
        print('1Password %s: %s' % (field, key(ending)))
    return 0 if nas_read and pbs_read else 1


if __name__ == '__main__':
    sys.exit(main())
