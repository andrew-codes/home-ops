#!/usr/bin/python3
"""Tells whether UDP datagrams reach a node on the corosync ports.

`listen` binds each port for a few seconds and prints, as JSON, the ports on which it received
the token, and the ports it could not bind. `send` sends the token to each port of a host.
Run `listen` on the receiving node first, `send` on the other node meanwhile. A port that is
already bound (EADDRINUSE) may be corosync's own, which the check cannot probe: it is reported
as busy and the playbook asks corosync for the link's state instead. Any other bind error is
reported as an error, never as busy.
"""
import argparse
import errno
import json
import select
import socket
import sys
import time


def ports(text):
    first, _, last = text.partition("-")
    return list(range(int(first), int(last or first) + 1))


def listen(args):
    sockets = {}
    busy = []
    errors = []
    for port in ports(args.ports):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.bind((args.bind, port))
        except OSError as failure:
            (busy if failure.errno == errno.EADDRINUSE else errors).append(port)
            sock.close()
            continue
        sockets[port] = sock
    received = set()
    deadline = time.time() + args.seconds
    while time.time() < deadline and len(received) < len(sockets):
        ready, _, _ = select.select(list(sockets.values()), [], [], 0.2)
        for sock in ready:
            data, _ = sock.recvfrom(256)
            if data.decode(errors="replace") == args.token:
                received.add(sock.getsockname()[1])
    json.dump({"received": sorted(received), "busy": busy, "errors": errors, "bound": sorted(sockets)}, sys.stdout)


def send(args):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    # Datagrams are lost silently, so each port gets the token a few times over the window.
    for _ in range(args.repeat):
        for port in ports(args.ports):
            sock.sendto(args.token.encode(), (args.host, port))
        time.sleep(args.pause)


parser = argparse.ArgumentParser()
sub = parser.add_subparsers(dest="mode", required=True)
one = sub.add_parser("listen")
one.add_argument("--ports", required=True)
one.add_argument("--token", required=True)
one.add_argument("--seconds", type=float, default=8)
one.add_argument("--bind", default="0.0.0.0")
two = sub.add_parser("send")
two.add_argument("--host", required=True)
two.add_argument("--ports", required=True)
two.add_argument("--token", required=True)
two.add_argument("--repeat", type=int, default=5)
two.add_argument("--pause", type=float, default=0.5)
options = parser.parse_args()
{"listen": listen, "send": send}[options.mode](options)
