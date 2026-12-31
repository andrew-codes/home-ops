#!/usr/bin/env python3
"""Collect the runner pod observation."""
import base64
import json
import pathlib
import subprocess
import sys
import tempfile

def main():
    line = sys.stdin.buffer.readline(1024 * 1024 + 1)
    if not line or len(line) > 1024 * 1024:
        raise ValueError('input missing or too large')
    data = json.loads(line)
    with tempfile.TemporaryDirectory(prefix='ci-pod-') as tmp:
        path = pathlib.Path(tmp)
        for name in ('probe', 'inventory'):
            (path / name).write_bytes(base64.b64decode(data[name], validate=True))
        command = [sys.executable, str(path / 'probe'), 'pod', '--inventory', str(path / 'inventory'), '--out', str(path / 'result')]
        try:
            result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        except subprocess.TimeoutExpired:
            print(json.dumps({'ok': False, 'probe': 'timeout'}), flush=True)
            return 1
        if not (path / 'result').exists():
            print(json.dumps({'ok': False, 'probe': 'error'}), flush=True)
            return 1
        record = (path / 'result').read_bytes()
        seen = json.loads(record)
        answer = {'ok': result.returncode == 0, 'targets': seen['targets'], 'github': seen['github']}
        if answer['ok']:
            answer['pod'] = base64.b64encode(record).decode()
        print(json.dumps(answer), flush=True)
        return 0 if answer['ok'] else 1
if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError):
        print(json.dumps({'ok': False, 'probe': 'error'}), flush=True)
        sys.exit(1)
