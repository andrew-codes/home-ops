#!/usr/bin/env python3
"""Run the probe in a pod built from the pinned runner template."""
import base64
import copy
import json
import os
import pathlib
import subprocess
import uuid

class Unproven(Exception):
    pass

class NotPassed(Unproven):
    """The pod's answer did not pass. Its pod is confirmed removed, so the read-only checks may still run."""

# The only words repeated from the pod's answer: the probe's own, which carry no address.
STATES = ('open', 'refused', 'timeout', 'unproven')
PROBE_ERRORS = {'error': 'The probe in the pod hit an error', 'timeout': 'The probe in the pod timed out'}

# Seconds. The cluster stops the pod at its deadline even when the job that would
# delete it is gone: the longest the job waits for it and talks to it, and 30 more.
READY_WAIT = 120
ATTACH_WAIT = 150
DEADLINE = READY_WAIT + ATTACH_WAIT + 30

def capture(argv, data=None, timeout=20):
    try:
        return subprocess.run(argv, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Unproven('Runner pod operation failed') from None

def remove(base, podname):
    """Deletes one probe pod and returns once a read shows the cluster no longer has it."""
    result = capture(base + ['delete', 'pod', podname, '--ignore-not-found=true', '--wait=true', '--timeout=60s'], timeout=70)
    if result.returncode:
        raise Unproven('Runner pod cleanup is unconfirmed')
    # A delete can succeed without having waited for the pod, so only an empty read of it shows it gone.
    left = capture(base + ['get', 'pod', podname, '--ignore-not-found=true', '-o', 'name'])
    if left.returncode or left.stdout.strip():
        raise Unproven('Runner pod cleanup is unconfirmed')

def template(base, root):
    manifest = pathlib.Path(root) / 'infrastructure/base/arc/helm-release-runner-set.yaml'
    # An empty patch with --local is kubectl's own YAML to JSON reader: it contacts no server.
    result = capture(base + ['patch', '--local', '-f', str(manifest), '--type=merge', '-p', '{}', '-o', 'json'])
    if result.returncode:
        raise Unproven('Runner template is unreadable')
    try:
        data = json.loads(result.stdout)['spec']['values']['template']['spec']
        if not isinstance(data, dict) or len(data['containers']) != 1 or len(data['initContainers']) != 1 or (data['initContainers'][0]['name'] != 'egress'):
            raise ValueError()
        return data
    except (ValueError, KeyError, TypeError):
        raise Unproven('Runner template is incomplete') from None

def judge(response, count):
    """The pod's own record when it passed. Otherwise prints what it saw and says which way it did not."""
    try:
        if response.returncode or len(response.stdout) > 1024 * 1024:
            raise ValueError()
        answer = json.loads(response.stdout)
    except ValueError:
        raise NotPassed('No complete answer came from kubectl attach') from None
    try:
        if 'probe' in answer:
            raise NotPassed(PROBE_ERRORS[answer['probe']])
        states, github, ok = answer['targets'], answer['github'], answer['ok']
        if len(states) != count or any(state not in STATES for state in states) or type(github) is not bool:
            raise ValueError()
        passed = github and all(state == 'refused' for state in states)
        if ok is not passed:
            raise ValueError()
        if passed:
            return base64.b64decode(answer['pod'], validate=True)
    except (ValueError, KeyError, TypeError):
        raise NotPassed('The pod agent gave an answer this job does not know') from None
    for index, state in enumerate(states, 1):
        print('Target %d: %s from a runner pod' % (index, state))
    print('GitHub: ' + ('reached' if github else 'not reached') + ' from a runner pod', flush=True)
    if 'open' in states:
        raise NotPassed('A listed target answered the runner pod')
    if any(state != 'refused' for state in states):
        raise NotPassed('A listed target was not shown refused to the runner pod')
    raise NotPassed('github.com was not reached from the runner pod')

def run(kubectl, config, root, agent, inventory, probe, evidence):
    if not os.path.isabs(kubectl) or not os.path.isabs(config):
        raise Unproven('Runner connection is incomplete')
    base = [kubectl, '--kubeconfig', config, '--namespace', 'arc-runners']
    expected = template(base, root)
    fetched = capture(base + ['get', 'helmrelease', 'control4-drivers-linux', '-o', 'json'])
    try:
        if fetched.returncode or json.loads(fetched.stdout)['spec']['values']['template']['spec'] != expected:
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise Unproven('The deployed runner template does not match the pinned source') from None
    spec = copy.deepcopy(expected)
    runner = spec['containers'][0]
    runner['command'] = ['python3', '-u', '-c', pathlib.Path(agent).read_text()]
    runner['stdin'] = True
    # Without it containerd closes the output as soon as the piped input ends, and attach returns nothing.
    runner['stdinOnce'] = True
    spec['activeDeadlineSeconds'] = DEADLINE
    runner.pop('args', None)
    podname = 'ci-isolation-' + uuid.uuid4().hex[:16]
    pod = {'apiVersion': 'v1', 'kind': 'Pod', 'metadata': {'name': podname, 'namespace': 'arc-runners'}, 'spec': spec}
    evidence = pathlib.Path(evidence)
    evidence.mkdir(mode=0o700, parents=True, exist_ok=True)
    handle = evidence / 'pod-cleanup.json'
    with handle.open('x') as file:
        json.dump({'name': podname, 'namespace': 'arc-runners'}, file)
    made = False
    confirmed = False
    failure = None
    result_bytes = None
    try:
        made = True
        response = capture(base + ['create', '-f', '-'], json.dumps(pod).encode(), timeout=40)
        if response.returncode:
            raise Unproven('Runner probe pod creation failed')
        confirmed = True
        response = capture(base + ['wait', '--for=condition=Ready', 'pod/' + podname, '--timeout=%ds' % READY_WAIT], timeout=READY_WAIT + 10)
        if response.returncode:
            raise Unproven('Runner probe pod did not become ready')
        packet = {'probe': base64.b64encode(probe).decode(), 'inventory': base64.b64encode(inventory).decode()}
        try:
            response = capture(base + ['attach', '-i', '-q', 'pod/' + podname], json.dumps(packet).encode() + b'\n', timeout=ATTACH_WAIT)
        except Unproven:
            raise NotPassed('No complete answer came from kubectl attach') from None
        result_bytes = judge(response, len(json.loads(inventory)['targets']))
    except Unproven as error:
        failure = error
    finally:
        if made:
            try:
                remove(base, podname)
                if not confirmed:
                    raise Unproven('Runner pod cleanup is unconfirmed')
                handle.unlink()
                print('Runner probe pod confirmed removed.', flush=True)
            except BaseException:
                raise Unproven('Runner pod cleanup is unconfirmed') from None
    if failure:
        raise failure
    return result_bytes
