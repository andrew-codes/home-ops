#!/usr/bin/env python3
"""One read-only control observation using memory-backed input and output."""
import base64
import json
import os
import subprocess
import sys

PROBE_BASE64 = '__FIXED_PROBE_BASE64__'
# set-up-firstmate-keys fills in both and installs the result as the one command of k8s-main's
# storage-check login, which then connects to this target alone, whatever it is sent. The CI
# network isolation job sends this file with the target left as it is.
STORAGE_TARGET = '__FIXED_STORAGE_TARGET__'

def main():
    line = sys.stdin.buffer.readline(1024 * 1024 + 1)
    if not line or len(line) > 1024 * 1024:
        raise ValueError('invalid input')
    data = json.loads(line)
    phase = data['phase']
    if phase not in ('control-before', 'control-after'):
        raise ValueError('invalid phase')
    storage_only = not STORAGE_TARGET.startswith('__')
    # The storage control is for one run of the Windows CI probe (resources/windows-ci).
    fields = {'phase', 'inventory'} | ({'before', 'host'} if phase == 'control-after' else set()) | ({'run'} if storage_only else set())
    if set(data) != fields:
        raise ValueError('invalid input fields')
    names = ['probe', 'inventory'] + (['before', 'host'] if phase == 'control-after' else []) + ['result']
    descriptors = []
    try:
        for name in names:
            fd = os.memfd_create('ci-control', os.MFD_CLOEXEC)
            descriptors.append(fd)
            if name != 'result':
                content = PROBE_BASE64 if name == 'probe' else data[name]
                os.write(fd, base64.b64decode(content, validate=True))
                os.lseek(fd, 0, os.SEEK_SET)
        paths = {name: f'/proc/self/fd/{fd}' for name, fd in zip(names, descriptors)}
        command = [sys.executable, paths['probe'], phase, '--inventory', paths['inventory'], '--out', paths['result']]
        if phase == 'control-after':
            command += ['--before', paths['before'], '--host-result', paths['host']]
        env = dict(os.environ)
        if storage_only:
            command.append('--storage-only')
            env['PROBE_STORAGE'] = STORAGE_TARGET
            env['PROBE_RUN'] = data['run']
        result = subprocess.run(command, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120, pass_fds=tuple(descriptors))
        if result.returncode:
            print(json.dumps({'ok': False}))
            return 1
        os.lseek(descriptors[-1], 0, os.SEEK_SET)
        content = os.read(descriptors[-1], 1024 * 1024 + 1)
        if len(content) > 1024 * 1024:
            raise ValueError('result exceeds limit')
        print(json.dumps({'ok': True, 'result': base64.b64encode(content).decode()}))
        return 0
    finally:
        for fd in descriptors:
            os.close(fd)
if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        print(json.dumps({'ok': False}))
        sys.exit(1)
