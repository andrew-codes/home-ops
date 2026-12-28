#!/usr/bin/env python3
"""Collect the CI host observation without writing its inputs to disk."""
import base64
import errno
import json
import os
import socket
import struct
import threading
import subprocess
import sys

PROBE_BASE64 = '__FIXED_PROBE_BASE64__'

class Capture:
    def __init__(self, interface):
        self.raw = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(3))
        self.raw.bind((interface, 0))
        self.raw.settimeout(.2)
        self.stop = False
        self.bad = False
        # Keep sockets bound until capture ends so later probes cannot reuse their source ports.
        self.sent, self.reached, self.watched, self.results, self.sockets = set(), set(), set(), [], []
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        try:
            while True:
                try:
                    frame, meta = self.raw.recvfrom(65535)
                except socket.timeout:
                    if self.stop:
                        return
                    continue
                if meta[1] != 0x0800:
                    continue
                head = frame
                if len(head) < 20 or head[0] >> 4 != 4:
                    raise ValueError('truncated IPv4 frame')
                if head[9] != 6:
                    continue
                ihl = (head[0] & 15) * 4
                if ihl < 20 or len(head) < ihl + 20 or int.from_bytes(head[6:8], 'big') & 0x1fff:
                    raise ValueError('invalid TCP frame')
                source, dest = socket.inet_ntoa(head[12:16]), socket.inet_ntoa(head[16:20])
                source_port, dest_port = struct.unpack('!HH', head[ihl:ihl+4])
                flags = head[ihl+13]
                outgoing = (source, dest, dest_port, source_port)
                incoming = (dest, source, source_port, dest_port)
                if meta[2] == socket.PACKET_OUTGOING and flags & 2 and outgoing in self.watched:
                    self.sent.add(outgoing)
                if meta[2] != socket.PACKET_OUTGOING and flags & 0x12 == 0x12 and incoming in self.watched:
                    self.reached.add(incoming)
        except (OSError, ValueError, IndexError, struct.error):
            self.bad = True

    def connect(self, address, port, timeout):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect((address, port))
            local = route.getsockname()[0]
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sockets.append(sock)
        sock.settimeout(timeout)
        sock.bind((local, 0))
        key = (local, address, port, sock.getsockname()[1])
        self.watched.add(key)
        try:
            sock.connect((address, port))
            result = 'open'
        except OSError as error:
            result = 'refused' if error.errno in (errno.ECONNREFUSED, errno.EACCES, errno.EPERM) else 'timeout' if isinstance(error, TimeoutError) else 'unproven'
        self.results.append((key, result))
        return result

    def complete(self):
        self.stop = True
        self.thread.join(timeout=5)
        if self.thread.is_alive():
            raise ValueError('capture did not stop')
        _, dropped = struct.unpack('II', self.raw.getsockopt(263, 6, 8))
        self.raw.close()
        for sock in self.sockets:
            sock.close()
        return not self.bad and dropped == 0

def interface(inventory):
    def command(*args):
        return json.loads(subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True).stdout)
    links = command('ip', '-j', 'link', 'show')
    if not isinstance(links, list) or not links or any(not isinstance(link, dict) or not link.get('ifname') or link.get('xdp') for link in links):
        raise ValueError('link check unproven')
    public = inventory['public']
    rows = command('ip', '-j', 'route', 'get', public['address'], 'ipproto', 'tcp', 'dport', str(public['port']))
    if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict) or not rows[0].get('dev'):
        raise ValueError('route unproven')
    return rows[0]['dev']

def verdict(observations, sent, reached, clean):
    keys = [key for key, _ in observations]
    results = [result for _, result in observations]
    if 'open' in results[1:-1] or any(key in reached for key in keys[1:-1]):
        return 'failed'
    if clean and all(key in sent for key in keys) and keys[0] in reached and keys[-1] in reached and results[0] == results[-1] == 'open' and all(value in {'refused', 'timeout'} for value in results[1:-1]):
        return 'passed'
    return 'unproven'

def main():
    line = sys.stdin.buffer.readline(1024 * 1024 + 1)
    if not line or len(line) > 1024 * 1024:
        raise ValueError('input missing or too large')
    data = json.loads(line)
    if not isinstance(data, dict) or set(data) != {'inventory', 'before'}:
        raise ValueError('bad input')
    inventory = json.loads(base64.b64decode(data['inventory'], validate=True))
    cap = Capture(interface(inventory))
    fd = os.memfd_create('ci-inventory', os.MFD_CLOEXEC)
    try:
        os.write(fd, base64.b64decode(data['inventory'], validate=True))
        os.lseek(fd, 0, os.SEEK_SET)
        probe = {'__name__': 'fixed_probe'}
        exec(base64.b64decode(PROBE_BASE64, validate=True), probe)
        targets, public, fingerprint = probe['inventory'](f'/proc/self/fd/{fd}')
        before = json.loads(base64.b64decode(data['before'], validate=True))
        probe['check_record'](before, fingerprint, len(targets), 'before')
        if any(value != 'open' for value in before['targets']):
            raise ValueError('control unproven')
        cap.connect(*public, 3)
        results = [cap.connect(address, number, 3) for _, address, number, _ in targets]
        public_result = cap.connect(*public, 3)
        outcome = verdict(cap.results, cap.sent, cap.reached, cap.complete())
        if outcome == 'failed':
            print(json.dumps({'ok': False, 'reached': True}))
            return 0
        if outcome != 'passed':
            raise ValueError('capture unproven')
        raw = json.dumps({'phase': 'host', 'session': before['session'], 'inventory': fingerprint, 'targets': results, 'public': public_result}).encode()
        print(json.dumps({'ok': True, 'host': base64.b64encode(raw).decode()}))
        return 0
    finally:
        os.close(fd)
        cap.stop = True
        cap.raw.close()
        for sock in cap.sockets:
            sock.close()
if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print(json.dumps({'ok': False}))
        sys.exit(0)
