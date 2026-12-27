#!/usr/bin/env python3
"""Collect the CI host observation without writing its inputs to disk."""
import base64
import json
import os
import subprocess
import sys

PROBE_BASE64 = '__FIXED_PROBE_BASE64__'

def read_input():
    line = sys.stdin.buffer.readline(1024 * 1024 + 1)
    if not line or len(line) > 1024 * 1024:
        raise ValueError('input missing or too large')
    result = json.loads(line)
    if not isinstance(result, dict) or set(result) != {'inventory', 'before'}:
        raise ValueError('bad input')
    return result

def firewall_clear():
    try:
        nft = subprocess.run(['nft', '-j', 'list', 'ruleset'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True)
        items = json.loads(nft.stdout)['nftables']
        output_chains = set()
        for item in items:
            chain = item.get('chain', {})
            if chain.get('hook') == 'output':
                if chain.get('policy', 'accept') != 'accept':
                    return False
                output_chains.add((chain.get('family'), chain.get('table'), chain.get('name')))
        for item in items:
            rule = item.get('rule', {})
            if (rule.get('family'), rule.get('table'), rule.get('chain')) in output_chains:
                return False
        for binary in ('iptables-legacy-save', 'ip6tables-legacy-save'):
            check = subprocess.run([binary], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True)
            for line in check.stdout.decode().splitlines():
                if line.startswith(':OUTPUT ') and line.split()[1] != 'ACCEPT':
                    return False
                if line.startswith('-A OUTPUT ') or line.startswith('-I OUTPUT '):
                    return False
        return True
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return False

def main():
    data = read_input()
    if not firewall_clear():
        print(json.dumps({'ok': False, 'firewall': 'unproven'}))
        return 1
    descriptors = []
    try:
        for name in ('probe', 'inventory', 'before', 'result'):
            fd = os.memfd_create('ci-observation', os.MFD_CLOEXEC)
            descriptors.append(fd)
            if name != 'result':
                content = PROBE_BASE64 if name == 'probe' else data[name]
                os.write(fd, base64.b64decode(content, validate=True))
                os.lseek(fd, 0, os.SEEK_SET)
        probe, inventory, before, output = (f'/proc/self/fd/{fd}' for fd in descriptors)
        result = subprocess.run([sys.executable, probe, 'host', '--inventory', inventory, '--before', before, '--out', output], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120, pass_fds=tuple(descriptors))
        if result.returncode != 2:
            print(json.dumps({'ok': False}))
            return 1
        os.lseek(descriptors[-1], 0, os.SEEK_SET)
        raw = os.read(descriptors[-1], 1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ValueError('result too large')
        print(json.dumps({'ok': True, 'host': base64.b64encode(raw).decode()}))
        return 0
    finally:
        for fd in descriptors:
            os.close(fd)
if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        print(json.dumps({'ok': False}))
        sys.exit(1)
