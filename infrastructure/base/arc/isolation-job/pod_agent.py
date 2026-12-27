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
        result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
        if result.returncode != 0:
            print(json.dumps({'ok': False}), flush=True)
            return 1
        print(json.dumps({'ok': True, 'pod': base64.b64encode((path / 'result').read_bytes()).decode()}), flush=True)
        return 0
if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        print(json.dumps({'ok': False}), flush=True)
        sys.exit(1)
