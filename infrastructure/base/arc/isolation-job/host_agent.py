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

def firewall_clear(data):
    try:
        nft = subprocess.run(['nft', '-j', 'list', 'ruleset'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True)
        items = json.loads(nft.stdout)['nftables']
        for item in items:
            if 'rule' in item or 'flowtable' in item:
                return False
            chain = item.get('chain', {})
            if chain.get('hook') and chain.get('policy', 'accept') != 'accept':
                return False
        for binary in ('iptables-legacy-save', 'ip6tables-legacy-save'):
            check = subprocess.run([binary], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True)
            for line in check.stdout.decode().splitlines():
                if line.startswith(':') and line.split()[1] not in {'ACCEPT', '-'}:
                    return False
                if line.startswith('-A ') or line.startswith('-I '):
                    return False
        links = json.loads(subprocess.run(['ip', '-j', 'link', 'show'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True).stdout)
        if not isinstance(links, list) or not links:
            return False
        for link in links:
            name = link.get('ifname')
            if not isinstance(name, str) or not name or link.get('xdp'):
                return False
            for direction in ('ingress', 'egress'):
                filters = subprocess.run(['tc', '-j', 'filter', 'show', 'dev', name, direction], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True)
                if json.loads(filters.stdout) != []:
                    return False
        attached = json.loads(subprocess.run(['bpftool', '-j', 'net'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True).stdout)
        if not isinstance(attached, list) or any(not isinstance(row, dict) or any(key not in {'xdp', 'tc', 'flow_dissector', 'netfilter'} or value != [] for key, value in row.items()) for row in attached):
            return False
        cgroups = json.loads(subprocess.run(['bpftool', '-j', 'cgroup', 'tree', '/sys/fs/cgroup'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True).stdout)
        if cgroups != []:
            return False
        inventory = json.loads(base64.b64decode(data['inventory'], validate=True))
        def route(target):
            result = subprocess.run(['ip', '-j', 'route', 'get', target['address'], 'ipproto', 'tcp', 'dport', str(target['port'])], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True)
            rows = json.loads(result.stdout)
            if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
                raise ValueError('route is ambiguous')
            return rows[0]
        public = route(inventory['public'])
        if not public.get('dev') or not public.get('gateway'):
            return False
        for target in inventory['targets']:
            current = route(target)
            if current.get('dev') != public['dev'] or current.get('gateway', target['address']) != public['gateway']:
                return False
        return True
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return False

def main():
    data = read_input()
    if not firewall_clear(data):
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
