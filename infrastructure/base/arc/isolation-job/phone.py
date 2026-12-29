#!/usr/bin/env python3
"""Start job.py inside the reviewed phone job: the launcher gives its target an empty stdin, one private agent and no
kubeconfig, and deletes its copy of the revision when the run ends."""
import json
import os
from pathlib import Path
import pwd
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
}
# The account's home as the system records it: the job's HOME goes with the run.
STATE = Path(pwd.getpwuid(os.getuid()).pw_dir) / '.local/state/home-ops/ci-isolation'


def unconfirmed(state):
    """The cleanup handles earlier runs left: each names a probe pod that may still exist."""
    return sorted(state.glob('*/evidence/pod-cleanup.json'))


def kubeconfig(address, agentsock, identity, known_hosts):
    """The CI cluster's kubeconfig, read from its own machine into the run's private copy, as the deploy writes it."""
    read = job.ssh_command(address, 'cat /etc/rancher/k3s/k3s.yaml', agentsock, identity, known_hosts)
    local = b'https://127.0.0.1:6443'
    content = job.invoke(read, timeout=30)
    if content.count(local) != 1:
        raise job.Stop('The CI kubeconfig is unreadable')
    job.CI_CONFIG.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(os.open(job.CI_CONFIG, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as file:
        file.write(content.replace(local, b'https://%s:6443' % address.encode()))


def main():
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    if unconfirmed(STATE):
        print('An earlier run left its runner pod cleanup unconfirmed; no new run starts.', file=sys.stderr)
        return 1
    folder = Path(tempfile.mkdtemp(prefix=time.strftime('%Y%m%dT%H%M%SZ-', time.gmtime()), dir=STATE))
    evidence = folder / 'evidence'
    evidence.mkdir()
    # A job that changes something returns only its receipt, so what the check says is kept with its evidence.
    with open(folder / 'job.log', 'wb') as log:
        os.dup2(log.fileno(), 1)
        os.dup2(log.fileno(), 2)
    agentsock = os.environ['SSH_AUTH_SOCK']
    host = (os.environ['HOME_OPS_HOST_IDENTITY'], os.environ['HOME_OPS_HOST_KNOWN_HOSTS'])
    try:
        fields = {name: job.invoke(['op', 'read', '--no-newline', reference]).decode()
                  for name, reference in FIELDS.items()}
        kubeconfig(job.ci_address(), agentsock, *host)
    except (job.Stop, OSError, ValueError):
        print('Isolation is unproven; a required step failed.', file=sys.stderr)
        return 1
    # job.py takes the fields on stdin. They are far smaller than a pipe holds, so the write cannot block.
    read, write = os.pipe()
    os.write(write, json.dumps(fields).encode() + b'\n')
    os.close(write)
    os.dup2(read, 0)
    # In this process, so that the launcher's signals reach the job that has a pod to remove.
    os.execv(sys.executable, [
        sys.executable, '-B', str(job.HERE / 'job.py'), '--pin-file', os.environ['HOME_OPS_CI_PIN_FILE'],
        '--evidence-dir', str(evidence), '--agent-socket', agentsock,
        '--control-identity', os.environ['HOME_OPS_CONTROL_IDENTITY'],
        '--control-known-hosts', os.environ['HOME_OPS_CONTROL_KNOWN_HOSTS'],
        '--host-identity', host[0], '--host-known-hosts', host[1]])


if __name__ == '__main__':
    sys.exit(main())
