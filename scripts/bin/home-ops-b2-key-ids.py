#!/usr/bin/python3 -I
"""Says which Backblaze application key each place uses, by the last four characters of its ID. Run by the job
`truenas:b2-key-ids` of scripts/bin/with-home-ops-secrets. It reads the NAS and the backup server over SSH and writes
nothing. Each machine reduces its own answer to names and ID endings, so no key leaves it."""
import ipaddress
import os
import subprocess
import sys

# What the machines run, on standard input. Each prints names and ID endings alone, and on a failure only its type,
# since a message could quote what was read.
NAS = '''
import json, subprocess
try:
    def call(method):
        return json.loads(subprocess.check_output(['midclt', 'call', method], stderr=subprocess.DEVNULL))
    for credential in call('cloudsync.credentials.query'):
        provider = credential['provider']
        if provider['type'] == 'B2':
            print('NAS credential "%s": key ...%s' % (credential['name'], provider['account'][-4:]))
    for method, what in (('cloudsync.query', 'cloud sync task'), ('cloud_backup.query', 'cloud backup task')):
        for task in call(method):
            print('NAS %s "%s": credential "%s"' % (what, task['description'], task['credentials']['name']))
except Exception as error:
    raise SystemExit('FAIL %s' % type(error).__name__)
'''
PBS = '''
import json, subprocess
try:
    found = json.loads(subprocess.check_output(
        ['proxmox-backup-manager', 's3', 'endpoint', 'list', '--output-format', 'json'], stderr=subprocess.DEVNULL))
    for endpoint in found:
        print('backup server S3 endpoint "%s": key ...%s' % (endpoint['id'], endpoint['access-key'][-4:]))
    if not found:
        print('backup server: no S3 endpoint')
except Exception as error:
    raise SystemExit('FAIL %s' % type(error).__name__)
'''
# The 1Password fields that hold a key ID, by the variable the job's entry hands each one in.
SAVED = {'HOME_OPS_B2_TRUENAS_KEY_ID': 'truenas/b2-key-id', 'HOME_OPS_B2_VELERO_KEY_ID': 'velero/key-id',
         'HOME_OPS_B2_TERRAFORM_KEY_ID': 'terraform-state/key-id'}


def read(machine, prefix, script):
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
        why = said[-1] if said and said[-1].startswith('FAIL ') else 'ssh ended with status %d' % result.returncode
        return 'FAIL  %s was not read: %s' % (machine, why), False
    return result.stdout.decode(errors='replace').rstrip('\n'), True


def main():
    nas, nas_read = read('the NAS', 'HOME_OPS_CHECK', NAS)
    print(nas)
    pbs, pbs_read = read('the backup server', 'HOME_OPS_PBS', PBS)
    print(pbs)
    for name, field in SAVED.items():
        print('1Password %s: key ...%s' % (field, os.environ[name].strip()[-4:]))
    return 0 if nas_read and pbs_read else 1


if __name__ == '__main__':
    sys.exit(main())
