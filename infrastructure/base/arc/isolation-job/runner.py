#!/usr/bin/env python3
"""Run the probe in a pod built from the pinned runner template."""
import base64
import copy
import json
import os
import pathlib
import re
import subprocess
import uuid

class Unproven(Exception):
    pass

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

def client(kubectl, config):
    return [kubectl, '--kubeconfig', config, '--namespace', 'arc-runners']

def remove(base, podname):
    """Deletes one probe pod and returns once a read shows the cluster no longer has it."""
    result = capture(base + ['delete', 'pod', podname, '--ignore-not-found=true', '--wait=true', '--timeout=60s'], timeout=70)
    if result.returncode:
        raise Unproven('Runner pod cleanup is unconfirmed')
    # A delete can succeed without having waited for the pod, so only an empty read of it shows it gone.
    left = capture(base + ['get', 'pod', podname, '--ignore-not-found=true', '-o', 'name'])
    if left.returncode or left.stdout.strip():
        raise Unproven('Runner pod cleanup is unconfirmed')

def settled(handle):
    handle.unlink()
    print('Runner probe pod confirmed removed.', flush=True)

def settle(kubectl, config, handle):
    """Removes the pod an earlier run's handle names, then the handle."""
    # The record decides what is deleted, so only the exact shape `run` writes is taken.
    try:
        record = json.loads(handle.read_text())
        podname = record['name']
        if record != {'name': podname, 'namespace': 'arc-runners'} or not re.fullmatch('ci-isolation-[0-9a-f]{16}', podname):
            raise ValueError()
    except (OSError, ValueError, KeyError, TypeError):
        raise Unproven('A kept pod cleanup record is not one this job writes') from None
    remove(client(kubectl, config), podname)
    settled(handle)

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

def run(kubectl, config, root, agent, inventory, probe, evidence):
    if not os.path.isabs(kubectl) or not os.path.isabs(config):
        raise Unproven('Runner connection is incomplete')
    base = client(kubectl, config)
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
        response = capture(base + ['attach', '-i', '-q', 'pod/' + podname], json.dumps(packet).encode() + b'\n', timeout=ATTACH_WAIT)
        if response.returncode or len(response.stdout) > 1024 * 1024:
            raise Unproven('Runner probe did not pass')
        try:
            answer = json.loads(response.stdout)
            if answer.get('ok') is not True:
                raise ValueError()
            result_bytes = base64.b64decode(answer['pod'], validate=True)
        except (ValueError, KeyError, TypeError):
            raise Unproven('Runner probe returned invalid evidence') from None
    except Unproven as error:
        failure = error
    finally:
        if made:
            try:
                remove(base, podname)
                if not confirmed:
                    raise Unproven('Runner pod cleanup is unconfirmed')
                settled(handle)
            except BaseException:
                raise Unproven('Runner pod cleanup is unconfirmed') from None
    if failure:
        raise failure
    return result_bytes
