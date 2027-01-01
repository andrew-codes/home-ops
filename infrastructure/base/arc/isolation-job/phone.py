#!/usr/bin/env python3
"""Start job.py inside the reviewed phone job: the launcher gives its target an empty stdin, one private agent and no
kubeconfig, and deletes its copy of the revision when the run ends."""
import json
import os
from pathlib import Path
import pwd
import re
import sys
import tempfile
import time

import job

FIELDS = {
    'host': 'op://home-ops/unifi/ip',
    'username': 'op://home-ops/unifi/username',
    'password': 'op://home-ops/unifi/password',
    'k8s': 'op://home-ops/k8s/ip',
    'nodeHost': 'op://home-ops/pve-node-2/host',
    'nodeName': 'op://home-ops/pve-node-2/hostname',
    'pveNext': 'op://home-ops/pve-next/host',
    'nas': 'op://home-ops/truenas/ip',
}
# The account's home as the system records it: the job's HOME goes with the run.
STATE = Path(pwd.getpwuid(os.getuid()).pw_dir) / '.local/state/home-ops/ci-isolation'


def unconfirmed(state):
    """The cleanup handles earlier runs left: each names a probe pod that may still exist.
    The launcher runs one changing job at a time, so only the job's own process can read them with no run coming
    between."""
    return sorted(state.glob('*/evidence/pod-cleanup.json'))


def kubeconfig(address, agentsock, identity, known_hosts):
    """A kubeconfig for the pinned address that holds only the certificate authority and client pair the CI machine's
    own file embeds. That file is the remote machine's: used as it is, it could name a program for kubectl to run
    here, files for it to read or another server."""
    read = job.ssh_command(address, 'cat /etc/rancher/k3s/k3s.yaml', agentsock, identity, known_hosts)
    content = job.invoke(read, timeout=30)
    shown = job.invoke([job.KUBECTL, 'config', 'view', '--raw', '-o', 'json', '--kubeconfig', '/dev/stdin'], content)
    try:
        value = json.loads(shown)
        [cluster], [user] = value['clusters'], value['users']
        if cluster['cluster']['server'] != 'https://127.0.0.1:6443':
            raise ValueError()
        trusted = {'server': 'https://%s:6443' % address,
                   'certificate-authority-data': cluster['cluster']['certificate-authority-data']}
        client = {key: user['user'][key] for key in ('client-certificate-data', 'client-key-data')}
    except (ValueError, KeyError, TypeError):
        raise job.Stop('The CI kubeconfig is unreadable') from None
    built = {'apiVersion': 'v1', 'kind': 'Config', 'current-context': 'ci',
             'clusters': [{'name': 'ci', 'cluster': trusted}], 'users': [{'name': 'ci', 'user': client}],
             'contexts': [{'name': 'ci', 'context': {'cluster': 'ci', 'user': 'ci'}}]}
    # A file in memory with no name: it goes with this process, also when the launcher that would delete the run's
    # folder is killed. kubectl opens it through this process's descriptor.
    held = os.memfd_create('ci-kubeconfig')
    os.write(held, json.dumps(built).encode())
    job.CI_CONFIG = Path('/proc/%d/fd/%d' % (os.getpid(), held))


def main():
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix=time.strftime('%Y%m%dT%H%M%SZ-', time.gmtime()), dir=STATE))
    evidence = folder / 'evidence'
    evidence.mkdir()
    # A job that changes something returns only its receipt, so what the check says is kept with its evidence.
    with open(folder / 'job.log', 'wb') as log:
        os.dup2(log.fileno(), 1)
        os.dup2(log.fileno(), 2)
    kept = unconfirmed(STATE)
    for handle in kept:
        # The log repeats a name only in the shape `runner.run` writes: anything else could be an address or a secret.
        try:
            record = json.loads(handle.read_text())
            name = record['name']
            if record != {'name': name, 'namespace': 'arc-runners'} or not re.fullmatch('ci-isolation-[0-9a-f]{16}', name):
                raise ValueError()
            pod = 'pod %s in namespace arc-runners' % name
        except (OSError, ValueError, KeyError, TypeError):
            pod = 'which is not one this job writes'
        print('No check starts while this cleanup record is kept: %s, %s.' % (handle, pod), file=sys.stderr)
    if kept:
        return 1
    agentsock = os.environ['SSH_AUTH_SOCK']
    host = (os.environ['HOME_OPS_HOST_IDENTITY'], os.environ['HOME_OPS_HOST_KNOWN_HOSTS'])
    try:
        job.step('loading the router fields')
        fields = {name: job.invoke(['op', 'read', '--no-newline', reference]).decode()
                  for name, reference in FIELDS.items()}
        job.step('reading the CI kubeconfig')
        kubeconfig(job.ci_address(), agentsock, *host)
    except job.Stop as error:
        job.failure(str(error))
        return 1
    except Exception:
        job.failure()
        return 1
    return job.main([
        '--pin-file', os.environ['HOME_OPS_CI_PIN_FILE'], '--evidence-dir', str(evidence), '--agent-socket', agentsock,
        '--control-identity', os.environ['HOME_OPS_CONTROL_IDENTITY'],
        '--control-known-hosts', os.environ['HOME_OPS_CONTROL_KNOWN_HOSTS'],
        '--host-identity', host[0], '--host-known-hosts', host[1]], fields)


if __name__ == '__main__':
    sys.exit(main())
