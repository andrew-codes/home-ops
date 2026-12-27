#!/usr/bin/env python3
"""Waits for a slot, then connects to the Windows CI guest.

    connection_limit.py <log> <host> <port>          ssh's ProxyCommand, with ProxyUseFdpass
    connection_limit.py <log> <host> <port> --check  exit 0 when the port answers, 1 when not

The network stops letting this computer reach the guest, for at least two minutes, after a few
new connections close together. ssh runs a ProxyCommand only for a new connection, never for a
command on a shared one, so every new one waits here, whatever asked for it: a lost connection,
a reboot, the next command. All runs on this computer share the log.

Python rather than nc: macOS's nc cannot pass its socket to ssh (its -F is another option), and
an nc that relays instead keeps ssh from seeing the server close the connection.
"""

import fcntl
import os
import socket
import sys
import time

LIMIT = 3
WINDOW = 120.0
# Past one window, so that only other runs taking every slot that frees can end it.
DEADLINE = 180.0
# Its own status: verify.yml tells this from a port that does not answer.
NO_SLOT = 75


def monotonic():
    # Unlike the wall clock it never jumps ahead, which would free slots early.
    return time.clock_gettime(time.CLOCK_MONOTONIC)


def wait_for_slot(log, clock=monotonic, sleep=time.sleep):
    """Records one connection in `log` and returns, once that leaves LIMIT or fewer in any WINDOW.

    Returns False, having recorded nothing, when no slot comes within DEADLINE. Any error reading
    or writing the log raises, so that nothing connects uncounted.
    """
    give_up = clock() + DEADLINE
    os.makedirs(os.path.dirname(log), mode=0o700, exist_ok=True)
    while True:
        with open(log, "a+") as file:
            # Held from the count to the record, so two connections cannot both take the last slot.
            fcntl.flock(file, fcntl.LOCK_EX)
            file.seek(0)
            now = clock()
            recorded = [float(at) for at in file.read().split()]
            # The clock starts again with this computer, so a time ahead of it is of a
            # connection made before, how long before unknown: it counts from now.
            times = [min(at, now) for at in recorded]
            if times != recorded:
                file.truncate(0)
                file.write("".join(f"{at!r}\n" for at in times))
            recent = [at for at in times if now - WINDOW <= at]
            if len(recent) < LIMIT:
                file.write(f"{now!r}\n")
                return True
        free = min(recent) + WINDOW
        if free >= give_up:
            return False
        print("Waiting for a free slot to connect to the guest.", file=sys.stderr, flush=True)
        # Just past it: a connection exactly WINDOW old still counts.
        sleep(free - now + 0.1)


def main(arguments):
    log, host, port = arguments[:3]
    check = arguments[3:] == ["--check"]
    if not wait_for_slot(log):
        print(
            "No free slot: other runs keep connecting to the guest. Try again in a few minutes.",
            file=sys.stderr,
        )
        return NO_SLOT
    try:
        # ssh's ConnectTimeout does not reach a ProxyCommand's connect.
        connection = socket.create_connection((host, int(port)), timeout=10)
    except OSError as error:
        print(f"Could not connect to {host} port {port}: {error}", file=sys.stderr)
        return 1
    with connection:
        if not check:
            connection.settimeout(None)
            # ssh reads the connected socket from our standard output, a unix socket.
            with socket.socket(fileno=os.dup(1)) as to_ssh:
                socket.send_fds(to_ssh, [b"\0"], [connection.fileno()])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
