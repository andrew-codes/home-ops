#!/usr/bin/env python3
"""wait-for-sshd.py ADDRESS [PORT]: returns once the SSH server there answers with its banner.

`sshd` returns to its caller before it listens, so a sign-in right after it can be refused.
"""
import socket
import sys
import time

address, port = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 22
end = time.monotonic() + 30
while True:
    try:
        with socket.create_connection((address, port), timeout=5) as server:
            if server.recv(4) == b'SSH-':
                sys.exit(0)
    except OSError:
        pass
    if time.monotonic() > end:
        sys.exit(f'no SSH server answers at {address}:{port}')
    time.sleep(0.1)
