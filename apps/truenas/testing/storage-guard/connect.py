"""Says whether <tcp|udp|ping> to <address> [port] gets an answer."""

import socket
import subprocess
import sys

protocol, address, *rest = sys.argv[1:]
port = int(rest[0]) if rest else 3260
try:
    if protocol == "ping":
        subprocess.run(["ping", "-c", "1", "-W", "1", address], check=True, capture_output=True)
    elif protocol == "tcp":
        socket.create_connection((address, port), 1).close()
    else:
        family = socket.AF_INET6 if ":" in address else socket.AF_INET
        udp = socket.socket(family, socket.SOCK_DGRAM)
        udp.settimeout(1)
        # Not connected: the NAS may answer from another of its addresses.
        udp.sendto(b"probe", (address, port))
        udp.recvfrom(100)
    print("answer")
except (OSError, subprocess.CalledProcessError):
    print("no answer")
