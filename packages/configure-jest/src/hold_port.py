"""A port of 127.0.0.1 for a Python test that the system gives to no other program: hold-port.ts beside this file, for unittest.

    from hold_port import hold_port     beside a link or import bridge to this file

    port = hold_port(self.addCleanup)
"""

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
