"""Ports of 127.0.0.1 for a Python test that the system gives to no other program: hold-port.ts beside this file, for unittest.

    from hold_port import hold_port     beside a link or import bridge to this file

    port = hold_port(self.addCleanup)
"""

import random
import socket


def hold_port(add_cleanup):
    """A TCP port for a server that the test starts later, or never. It refuses connections while no server listens there.

    It is the test's until the cleanups run: pass addCleanup before the server starts, so that the server stops first.
    hold-port.ts says why it is the near end of an open connection, and why the server has to set SO_REUSEADDR.
    """
    peer = socket.create_server(("127.0.0.1", 0))
    add_cleanup(peer.close)
    near = socket.socket()
    add_cleanup(near.close)
    # Bound first, because the system gives a port that connect() chose to other connections too.
    near.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    near.bind(("127.0.0.1", 0))
    near.connect(peer.getsockname())
    return near.getsockname()[1]


def free_udp_ports(count=1):
    """The first of `count` neighbouring UDP ports, for a program that sets no SO_REUSEADDR: nothing can hold a port for it.

    They lie below the ports that Linux (from 32768) and macOS (from 49152) give to a program that asks for any. They are
    chosen at random, so that tests that run side by side do not meet.
    """
    while True:
        first = random.randrange(20000, 30000)
        probes = [socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in range(count)]
        try:
            for offset, probe in enumerate(probes):
                probe.bind(("127.0.0.1", first + offset))
            return first
        except OSError:
            continue
        finally:
            for probe in probes:
                probe.close()
