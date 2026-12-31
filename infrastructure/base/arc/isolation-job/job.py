#!/usr/bin/env python3
"""Run the CI network checks with configuration and keys supplied by the reviewed job launcher."""
import argparse
import base64
import collections
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
KUBECTL = shutil.which('kubectl') or ''
CI_CONFIG = ROOT / 'resources/k8s/._secrets/ci/.kube/config'
PROBE = ROOT / 'infrastructure/base/arc/probe.py'

class Stop(Exception):
    pass

# What the run is doing, for its failure line: fixed words, because a reply's own
# text can hold private values.
STEP = 'checking the job\'s inputs'

def step(name):
    global STEP
    STEP = name

def failure(reason=''):
    print('Isolation is unproven; failed while %s%s.' % (STEP, ': ' + reason if reason else ''), file=sys.stderr)

# The router reader's sentences. Its output is repeated only when it is one of
# these, so that nothing it was sent can reach the log.
ROUTER_REASONS = {
    'Router plan did not pass', 'Router verification did not pass',
    *('The router %s step did not complete' % name for name in ('sign-in', 'plan', 'verification')),
}

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, HERE / path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module
fixed = load('ci_targets', '../targets.py')
storage = load('ci_storage', 'storage_source.py')
runner = load('ci_runner', 'runner.py')

def b64(data):
    return base64.b64encode(data).decode()

def invoke(args, data=None, timeout=20):
    try:
        result = subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Stop('A required step failed or timed out') from None
    if result.returncode:
        raise Stop('A required step failed')
    if len(result.stdout) > 4 * 1024 * 1024:
        raise Stop('A result exceeded its limit')
    return result.stdout

def config(value=None):
    """The eight fields, from `value` or from a line on stdin."""
    if value is None:
        raw = sys.stdin.buffer.readline(1024 * 1024 + 1)
        if not raw or len(raw) > 1024 * 1024:
            raise Stop('Job input is missing or too large')
    try:
        if value is None:
            value = json.loads(raw)
        fields = {'host', 'username', 'password', 'k8s', 'nodeHost', 'nodeName', 'pveNext', 'nas'}
        if not isinstance(value, dict) or set(value) != fields or any((not isinstance(v, str) or not v.strip() for v in value.values())):
            raise ValueError()
        ipaddress.IPv4Address(value['k8s'])
        return value
    except (ValueError, TypeError):
        raise Stop('Job input is invalid') from None

def pin(path):
    value = ''.join(Path(path).read_text().split()).replace(':', '').upper()
    if len(value) != 64 or any((c not in '0123456789ABCDEF' for c in value)):
        raise Stop('The router pin is invalid')
    return ':'.join((value[i:i + 2] for i in range(0, 64, 2)))

def router_rules(value):
    """The rules the reader names, each repeated only when rule-names.json holds it."""
    known = set(json.loads((ROOT / 'apps/unifi/src/ci/rule-names.json').read_text()))
    said = ''
    for key, label in (('failed', 'Failed'), ('unchecked', 'Not checked')):
        names = value.get(key)
        if isinstance(names, list) and names:
            counted = collections.Counter(
                name if isinstance(name, str) and name in known else 'an unrecognised rule' for name in names)
            said += '. %s: %s' % (label, ', '.join(
                name if times == 1 else '%s (%d times)' % (name, times) for name, times in counted.items()))
    return said


def check_router(cfg, sources, router_pin):
    """The router's plan has nothing to change and its CI rules read back as intended."""
    payload = {key: cfg[key] for key in ('host', 'username', 'password', 'k8s', 'nodeHost', 'nodeName')}
    payload.update(macbook=sources, pin=router_pin)
    raw = invoke(['yarn', 'tsx', str(HERE / 'router-session.ts')], json.dumps(payload).encode(), 120)
    try:
        value = json.loads(raw)
    except ValueError:
        raise Stop('Router output is invalid') from None
    if not isinstance(value, dict):
        raise Stop('Router output is invalid')
    if 'unproven' in value:
        reason = value['unproven']
        known = isinstance(reason, str) and reason in ROUTER_REASONS
        raise Stop(reason + router_rules(value) if known else 'The router gave no recognised reason')
    # `== {'verified': True}` would also take 1.
    if not isinstance(value, dict) or list(value) != ['verified'] or value['verified'] is not True:
        raise Stop('Router output is invalid')

def ci_address():
    return str(ipaddress.IPv4Address(fixed.ci_address(ROOT)))

def ssh_command(address, remote, agentsock, identity, known_hosts, user='root'):
    if any(not os.path.isabs(path) or '"' in path or '\n' in path for path in (agentsock, identity, known_hosts)):
        raise Stop('SSH paths are invalid')
    return ['/usr/bin/ssh', '-F', '/dev/null', '-i', identity, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', f'UserKnownHostsFile="{known_hosts}"', '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ForwardAgent=no', '-o', f'IdentityAgent="{agentsock}"', '-o', 'ConnectTimeout=10', user + '@' + address, remote]

def ssh(agent, address, payload, agentsock, identity, known_hosts):
    source = (HERE / agent).read_text()
    marker = '__FIXED_PROBE_BASE64__'
    if source.count(marker) != 1:
        raise Stop('The fixed SSH command is invalid')
    source = source.replace(marker, b64(PROBE.read_bytes()))
    remote = 'command -v python3 >/dev/null || { printf \'%s\\n\' \'{"ok":false,"python_missing":true}\'; exit 0; }; python3 -u -c ' + shlex.quote(source)
    args = ssh_command(address, remote, agentsock, identity, known_hosts)
    return reply(args, payload, 'result' if agent == 'control_agent.py' else 'host')

def reply(args, payload, field):
    """What an agent answered over `args`, or a failure that names no host."""
    try:
        raw = invoke(args, json.dumps(payload).encode() + b'\n', 150)
    except Stop:
        raise Stop('An SSH observation is unproven') from None
    try:
        value = json.loads(raw)
        if value.get('python_missing') is True:
            raise Stop('Python 3 is missing; the SSH observation is unproven')
        if value.get('reached') is True:
            raise Stop('CI host isolation failed: a target answered')
        if value.get('ok') is not True:
            raise ValueError()
        return base64.b64decode(value[field], validate=True)
    except (ValueError, KeyError, TypeError):
        raise Stop('An SSH observation is unproven') from None

def target_list(cfg):
    """The fixed list, from the values this job was handed and the pinned storage facts."""
    step('reading the storage settings')
    try:
        facts = storage.read(ROOT)
    except (OSError, ValueError):
        raise Stop('The pinned storage network facts could not be read') from None
    step('building the target list')
    values = {'unifi/ip': cfg['host'], 'k8s/ip': cfg['k8s'], 'pve-node-2/host': cfg['nodeHost'],
              'pve-next/host': cfg['pveNext'], 'truenas/ip': cfg['nas']}
    return fixed.build(values, facts)

def run(cfg, pinfile, evidence, agentsock, control_identity, control_hosts, host_identity, host_hosts):
    if os.environ.get('OP_SERVICE_ACCOUNT_TOKEN'):
        raise Stop('The vault token must not reach the job')
    if not agentsock or os.environ.get('SSH_AUTH_SOCK') != agentsock:
        raise Stop('The private job agent is unavailable')
    try:
        if not stat.S_ISSOCK(os.stat(agentsock).st_mode):
            raise Stop('The private job agent is invalid')
    except OSError:
        raise Stop('The private job agent is invalid') from None
    ssh_files = (control_identity, control_hosts, host_identity, host_hosts)
    if any(not os.path.isabs(path) or not Path(path).is_file() for path in ssh_files) or control_identity == host_identity or control_hosts == host_hosts:
        raise Stop('The destination-specific SSH inputs are invalid')
    directory = Path(evidence)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or any(directory.iterdir()):
        raise Stop('The private evidence directory is invalid')
    # The addresses the CI network admits, as unifi:ci-verify takes them: the MacBook Pro's, then firstmate's.
    step('reading the router')
    check_router(cfg, os.environ.get('CI_MACBOOK_IPS', ''), pin(pinfile))
    inv = target_list(cfg)
    payload = json.dumps(inv, sort_keys=True, separators=(',', ':')).encode()
    print('Router CI rules read back. Targets:', len(inv['targets']), flush=True)
    probe = PROBE.read_bytes()
    step('running the runner pod check')
    pod_failure = None
    try:
        pod = runner.run(KUBECTL, str(CI_CONFIG), ROOT, HERE / 'pod_agent.py', payload, probe, evidence)
    except runner.NotPassed as error:
        # The controls and the host check only read, so one run shows their verdicts too. The run still fails.
        # Said at once: a later step that fails would otherwise take this reason's place.
        print('The runner pod check did not pass: %s.' % error, flush=True)
        pod, pod_failure = None, error
    step('running the control check before the host check')
    before = ssh('control_agent.py', cfg['k8s'], {'phase': 'control-before', 'inventory': b64(payload)}, agentsock, control_identity, control_hosts)
    print('Host capture limit: driver and pre-socket receive filtering remain unproven.')
    step('running the CI host check')
    host = ssh('host_agent.py', ci_address(), {'inventory': b64(payload), 'before': b64(before)}, agentsock, host_identity, host_hosts)
    step('running the control check after the host check')
    after = ssh('control_agent.py', cfg['k8s'], {'phase': 'control-after', 'inventory': b64(payload), 'before': b64(before), 'host': b64(host)}, agentsock, control_identity, control_hosts)
    if pod_failure:
        # Only probe.py's verify binds these to one run and one 15 minutes, and it needs a pod that passed.
        print('The CI host check and both controls returned observations; they were not verified as a set.', flush=True)
        step('running the runner pod check')
        raise pod_failure
    step('verifying the observations')
    with tempfile.TemporaryDirectory(prefix='ci-verify-') as temp:
        directory = Path(temp)
        for name, data in [('inventory', payload), ('pod', pod), ('before', before), ('host', host), ('after', after)]:
            (directory / name).write_bytes(data)
        args = [sys.executable, str(PROBE), 'verify', '--inventory', str(directory / 'inventory'), '--before', str(directory / 'before'), '--host-result', str(directory / 'host'), '--after', str(directory / 'after'), '--pod-result', str(directory / 'pod')]
        out = invoke(args, timeout=20)
        directory = Path(evidence)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / 'isolation-result.txt').write_bytes(out)
        for name, data in [('pod', pod), ('before', before), ('host', host), ('after', after)]:
            (directory / ('isolation-' + name + '.json')).write_bytes(data)
    print('TCP isolation checks passed; results saved privately.', flush=True)

def main(argv=None, fields=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--pin-file', required=True)
    parser.add_argument('--evidence-dir', required=True)
    parser.add_argument('--agent-socket', required=True)
    parser.add_argument('--control-identity', required=True)
    parser.add_argument('--control-known-hosts', required=True)
    parser.add_argument('--host-identity', required=True)
    parser.add_argument('--host-known-hosts', required=True)
    args = parser.parse_args(argv)
    os.umask(63)
    os.chdir(ROOT)

    def interrupted(_signal, _frame):
        raise Stop('The job was interrupted')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    step('checking the job\'s inputs')
    try:
        run(config(fields), args.pin_file, args.evidence_dir, args.agent_socket, args.control_identity, args.control_known_hosts, args.host_identity, args.host_known_hosts)
        return 0
    except (Stop, fixed.Unproven, runner.Unproven) as error:
        failure(str(error))
        return 1
    except Exception:
        # A traceback would quote the reply that caused it.
        failure()
        return 1
    except KeyboardInterrupt:
        failure('the job was interrupted')
        return 1
if __name__ == '__main__':
    sys.exit(main())
