#!/usr/bin/env python3
"""Exercise the fixed host agent through the disposable k3s lab's CHECK hook."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

name, phase, allowed, blocked = sys.argv[1:]
if phase not in {'preblock', 'blocked-before-traffic', 'blocked'}:
    print('Packet check: not scheduled for this phase')
    sys.exit(0)
root = Path(os.environ['PACKET_REPO'])
source = (root / 'infrastructure/base/arc/isolation-job/host_agent.py').read_text()
probe = (root / 'infrastructure/base/arc/probe.py').read_text()
# The lab's control is private; production inventories still require a public address.
old = 'not test_private_public and not public_ip.is_global'
if probe.count(old) != 1 or source.count('__FIXED_PROBE_BASE64__') != 1:
    raise SystemExit('Packet check: unexpected fixed probe')
probe = probe.replace(old, 'not test_private_public and not (public_ip.is_global or public_ip.is_private)')
source = source.replace('__FIXED_PROBE_BASE64__', base64.b64encode(probe.encode()).decode())

def run(target, port):
    inventory = {'home_ranges': [target + '/32'], 'router_addresses': [target], 'forwards': [], 'targets': [{'kind': 'home', 'address': target, 'port': port}, {'kind': 'router', 'address': target, 'port': port}], 'public': {'address': allowed, 'port': 8443}}
    fingerprint = hashlib.sha256(json.dumps(inventory, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    before = {'phase': 'before', 'session': 'lab', 'inventory': fingerprint, 'targets': ['open', 'open']}
    encode = lambda obj: base64.b64encode(json.dumps(obj).encode()).decode()
    payload = json.dumps({'inventory': encode(inventory), 'before': encode(before)}).encode() + b'\n'
    result = subprocess.run(['docker', 'exec', '-i', name, 'python3', '-u', '-c', source], input=payload, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60, check=True)
    return json.loads(result.stdout)

if phase == 'preblock':
    if run(blocked, 8444).get('ok') is not True or run(allowed, 8443) != {'ok': False, 'reached': True}:
        raise SystemExit('Packet check: baseline or answering target failed')
    print('Packet check: baseline passed; answering target failed isolation')
else:
    if run(blocked, 8444) != {'ok': False}:
        raise SystemExit('Packet check: local block was not unproven')
    print('Packet check: local OUTPUT block is unproven')
