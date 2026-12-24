#!/usr/bin/env python3
"""Check the runner's path to GitHub and its configured home-network boundary."""

import argparse
import errno
import ipaddress
import socket
import sys
import urllib.request

REFUSED = {errno.ECONNREFUSED, errno.EACCES, errno.EPERM}


def refused(address, port, protocol, timeout):
    family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
    kind = socket.SOCK_STREAM if protocol == "tcp" else socket.SOCK_DGRAM
    try:
        with socket.socket(family, kind) as connection:
            connection.settimeout(timeout)
            connection.connect((str(address), port))
            if protocol == "udp":
                connection.send(b"\x00")
                connection.recv(1)
    except OSError as error:
        return error.errno in REFUSED
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", action="append", required=True, help="Home CIDR; repeat for every range")
    parser.add_argument("--router", action="append", required=True, help="Router IP; repeat for every address")
    parser.add_argument("--forward", action="append", required=True, help="Forwarded tcp/port or udp/port; use none only when there are no forwards")
    parser.add_argument("--github-url", default="https://github.com/", help="Reachability URL (override only for isolated tests)")
    args = parser.parse_args()
    try:
        homes = [ipaddress.ip_network(value, strict=True) for value in args.home]
        routers = [ipaddress.ip_address(value) for value in args.router]
        if "none" in args.forward and args.forward != ["none"]:
            raise ValueError("none cannot be combined with forwarded ports")
        ports = {(protocol, port) for protocol in ("tcp",) for port in (22, 80, 443)}
        for value in args.forward:
            if value == "none":
                continue
            protocol, text = value.split("/", 1)
            port = int(text)
            if protocol not in {"tcp", "udp"} or not 1 <= port <= 65535:
                raise ValueError(f"invalid forward: {value}")
            ports.add((protocol, port))
    except ValueError as error:
        parser.error(str(error))

    try:
        with urllib.request.urlopen(args.github_url, timeout=10) as response:
            if not 200 <= response.status < 400:
                raise OSError(f"HTTP {response.status}")
        print(f"Reachable: {args.github_url}")
    except OSError as error:
        print(f"Reachability check failed for {args.github_url}: {error}", file=sys.stderr)
        return 1

    failures = 0
    for network in homes:
        for address in sorted({network.network_address, network.broadcast_address}):
            for port in (22, 80, 443):
                if not refused(address, port, "tcp", 3):
                    print(f"not refused: {address} tcp/{port}", file=sys.stderr)
                    failures += 1
    for address in routers:
        for protocol, port in sorted(ports):
            if not refused(address, port, protocol, 3):
                print(f"not refused: {address} {protocol}/{port}", file=sys.stderr)
                failures += 1
    if not failures:
        print(
            "Refusals alone cannot distinguish a router deny from a closed port "
            "or a pod-local rule; router proof is required before cutover.",
            file=sys.stderr,
        )
    return 1


if __name__ == "__main__":
    sys.exit(main())
