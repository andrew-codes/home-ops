#!/usr/bin/env python3
"""Waits for a slot, then connects to the Windows CI guest.

    connection_limit.py <log> <host> <port> <notices>          ssh's ProxyCommand, with ProxyUseFdpass
    connection_limit.py <log> <host> <port> <notices> --check  exit 0 when the port answers, 69 when not

What the operator has to know, such as a wait, is also added to <notices>, which
guest-session.ts shows: ssh discards a ProxyCommand's stderr while it keeps a connection open
(ControlPersist), and Ansible holds a task's output until it ends.

Any other status is a fault here, not an answer about the guest.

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
# Past one window, so that a full log alone does not end it: it takes other runs using every slot
# that frees, or this computer being slow to lock or record the log.
DEADLINE = 180.0
# What a check gives a starting guest to answer, as verify did before it was limited.
GRACE = 15.0
# Statuses of their own: verify.yml tells these from a fault, which is 1.
NO_ANSWER = 69
NO_SLOT = 75
PENDING = "pending"


def monotonic():
    # Unlike the wall clock it never jumps ahead, which would free slots early.
    return time.clock_gettime(time.CLOCK_MONOTONIC)


def read(log):
    try:
        with open(log) as file:
            return file.read().split()
    except FileNotFoundError:
        return []


def write(log, entries):
    # Replaced whole, so a run killed midway leaves the earlier count and never a part of it,
    # and on the disk before this returns, so a computer that stops then keeps it.
    with open(f"{log}.new", "w") as file:
        file.write("".join(f"{entry}\n" for entry in entries))
        file.flush()
        os.fsync(file.fileno())
        os.replace(f"{log}.new", log)
        folder = os.open(os.path.dirname(log), os.O_RDONLY)
        try:
            os.fsync(folder)
        finally:
            os.close(folder)
        # macOS's fsync stops at the drive's cache, which this empties.
        if hasattr(fcntl, "F_FULLFSYNC"):
            fcntl.fcntl(file.fileno(), fcntl.F_FULLFSYNC)


def locked(lock, give_up, clock, sleep):
    while clock() < give_up:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            sleep(0.1)
    return False


def dial_within_limit(log, dial, clock=monotonic, sleep=time.sleep, say=lambda message: None):
    """Calls `dial` once that leaves LIMIT or fewer connections in any WINDOW, and returns its result.

    Returns None, having dialed nothing, when that does not come within DEADLINE. Any error
    reading or writing the log raises, so that nothing connects uncounted.
    """
    give_up = clock() + DEADLINE
    os.makedirs(os.path.dirname(log), mode=0o700, exist_ok=True)
    with open(f"{log}.lock", "a") as lock:
        while True:
            if not locked(lock, give_up, clock, sleep):
                return None
            now = clock()
            # The lock is held over a dial, so a pending entry is of a run that was killed
            # during one. A time ahead of the clock is from before this computer restarted.
            # Either was at a time unknown, and counts from now.
            times = [now if at == PENDING else min(float(at), now) for at in read(log)]
            recent = [at for at in times if now - WINDOW <= at]
            if len(recent) < LIMIT:
                break
            write(log, recent)
            fcntl.flock(lock, fcntl.LOCK_UN)
            free = min(recent) + WINDOW
            if free >= give_up:
                return None
            say(f"Waiting {free - now:.0f} s for a free slot to connect to the guest.")
            # Just past it: a connection exactly WINDOW old still counts.
            sleep(free - now + 0.1)
        write(log, recent + [PENDING])
        if clock() >= give_up:
            write(log, recent)
            return None
        try:
            return dial()
        finally:
            # Timed once the dial is over, so no connection is older than its entry says.
            write(log, recent + [clock()])


def main(arguments):
    log, host, port, notices = arguments[:4]
    check = arguments[4:] == ["--check"]

    def say(message):
        print(message, file=sys.stderr, flush=True)
        with open(notices, "a") as file:
            file.write(f"{message}\n")

    began = []

    def dial():
        began.append(monotonic())
        try:
            # ssh's ConnectTimeout does not reach a ProxyCommand's connect.
            return socket.create_connection((host, int(port)), timeout=10)
        except OSError as error:
            return error

    # A check asks again, as the guest may still be starting. Each try is a connection.
    for last in [False, True] if check else [True]:
        try:
            result = dial_within_limit(log, dial, say=say)
        except Exception as error:
            say(f"Stopped, as the connection log could not be read or written: {error}")
            raise
        if result is None:
            say(
                "Gave up without connecting to the guest, as no connection could start within"
                f" {DEADLINE:.0f} s. Try again in a few minutes."
            )
            return NO_SLOT
        if isinstance(result, socket.socket):
            break
        print(f"Could not connect to {host} port {port}: {result}", file=sys.stderr)
        if last:
            return NO_ANSWER
        # Counted from the first try, which may itself have waited for its slot.
        time.sleep(max(0, began[0] + GRACE - monotonic()))
    with result as connection:
        if not check:
            connection.settimeout(None)
            # ssh reads the connected socket from our standard output, a unix socket.
            with socket.socket(fileno=os.dup(1)) as to_ssh:
                socket.send_fds(to_ssh, [b"\0"], [connection.fileno()])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
