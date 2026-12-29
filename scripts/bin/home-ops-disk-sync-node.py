#!/usr/bin/python3 -I
"""What home-ops-disk-sync.py runs on the node: times small synced writes as etcd makes them, first alone, then beside
a steady load, and prints the times as one line of JSON.

    home-ops-disk-sync-node.py <folder> <major:minor of its block device> <seconds of each part>
        <MiB of load a second> <seconds until it is ended> <seconds of silence on stdin until it is ended>

Everything goes to one file that never has a name. The kernel frees it when this process is gone, a killed one too, and
after a crash of the node when the file system is next mounted. So there is no step that removes it, and only this one
process, with threads, ever holds it. A write that hangs inside the kernel keeps both until the drive answers."""
from concurrent.futures import ThreadPoolExecutor
import errno
import json
import mmap
import os
import select
import signal
import sys
import threading
import time

# The write size of the fio test that is commonly used to judge a disk for etcd. This cluster's own etcd wrote about
# 3600 bytes a sync in December 2026.
RECORD_BYTES = 2300
# Slower than the 10 ms limit on a sync, so a sync within the limit never delays the next one, and faster than the
# cluster's own etcd, which synced about 7 times a second then.
SYNCS_PER_SECOND = 50
# A part waits this long at its end for the syncs that are still behind, so a short hiccup there drops none of them. One
# that is not made by then is later than the 500 ms that already stop the move.
LATE_SECONDS = 1
MIB = 1024 * 1024
# The load goes round and round in this much of the file.
LOAD_AREA = 64 * MIB
FREE_NEEDED = 5 * 1024 * MIB


class Stopped(Exception):
    """The test cannot be made. The text goes to the job."""


def leave_with_the_connection(silent):
    """Ends this process when the job or its connection is gone. sshd sends no signal then: it closes stdin, or, when
    the network drops everything, does nothing at all. So the job writes to stdin every second, and silence ends it."""
    # Not through sys.stdin, whose lock a thread still waiting in it would hold when Python shuts down.
    while select.select([0], [], [], silent)[0] and os.read(0, 4096):
        pass
    os._exit(1)


def wait_until(due):
    pause = due - time.perf_counter()
    if pause > 0:
        time.sleep(pause)


def write_whole(file, data, offset):
    if os.pwrite(file, data, offset) != len(data):
        raise Stopped('a write was cut short')


def pace(per_second):
    """Yields each time a write may begin, a full interval after the one before it began. So a slow write leaves out the
    ones it held up, and none of them follows in a burst. The interval is by this clock: when the computer starts a
    write late, the next one is closer to it by that much."""
    while True:
        began = time.perf_counter()
        yield
        wait_until(began + 1 / per_second)


def sync_times(file, offset, start, seconds):
    """The microseconds from when each sync was due until it was done.

    From when it was due, not from its own start: while the drive stalls, the syncs that etcd would have asked for in
    that time wait too, and each of them counts. A time is never shorter than the fdatasync itself, which is what
    etcd's own metric holds."""
    record = os.urandom(RECORD_BYTES)
    times = []
    for number in range(seconds * SYNCS_PER_SECOND):
        due = start + number / SYNCS_PER_SECOND
        wait_until(due)
        if time.perf_counter() >= start + seconds + LATE_SECONDS:
            break
        write_whole(file, record, offset + number * RECORD_BYTES)
        os.fdatasync(file)
        times.append(int((time.perf_counter() - due) * 1000000))
    return times


def write_load(direct, block, end, turns):
    """Writes the load, one block a turn, until the time is over, and returns the bytes written."""
    written = 0
    for _ in turns:
        if time.perf_counter() >= end:
            return written
        write_whole(direct, block, written % LOAD_AREA)
        written += MIB


def measure(folder, number, seconds, mib_per_second):
    # Everything below goes through this one opened folder, so a mount that changed since the job looked is noticed.
    opened = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    if os.fstat(opened).st_dev != os.makedev(*map(int, number.split(':'))):
        raise Stopped('the folder is on another file system')
    space = os.fstatvfs(opened)
    if space.f_bavail * space.f_frsize < FREE_NEEDED:
        raise Stopped('under %d GiB is free' % (FREE_NEEDED // MIB // 1024))
    part = seconds * SYNCS_PER_SECOND * RECORD_BYTES
    file = os.open('.', os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=opened)
    # Reserved before the first write, as etcd reserves its log.
    os.posix_fallocate(file, 0, LOAD_AREA + 2 * part)
    # Past the page cache, or each fdatasync of the small writes would write the load out too.
    direct = os.open('/proc/self/fd/%d' % file, os.O_WRONLY | os.O_DIRECT)
    # Direct I/O needs memory aligned to the drive's blocks, which a mapping is.
    block = mmap.mmap(-1, MIB)
    block.write(os.urandom(MIB))
    alone = sync_times(file, LOAD_AREA, time.perf_counter(), seconds)
    # The first write to a reserved block also changes the file system's own records, which a VM's writes to its disk
    # do not. So the load's area is written once before the load is timed. Both take their turns from the one pace.
    turns = pace(mib_per_second)
    for offset, _ in zip(range(0, LOAD_AREA, MIB), turns):
        write_whole(direct, block, offset)
    os.fdatasync(file)
    with ThreadPoolExecutor(1) as pool:
        start = time.perf_counter()
        load = pool.submit(write_load, direct, block, start + seconds, turns)
        loaded = sync_times(file, LOAD_AREA + part, start, seconds)
        return {'alone': alone, 'loaded': loaded, 'load_bytes': load.result()}


def main(folder, number, seconds, mib_per_second, limit, silent):
    # The signal's default action ends the process, whatever its threads are doing outside the kernel.
    signal.alarm(int(limit))
    threading.Thread(target=leave_with_the_connection, args=(int(silent),), daemon=True).start()
    try:
        answer = measure(folder, number, int(seconds), int(mib_per_second))
    except Stopped as reason:
        answer = {'stopped': str(reason)}
    except OSError as error:
        answer = {'stopped': errno.errorcode.get(error.errno, 'OSError')}
    print(json.dumps(answer))
    return 1 if 'stopped' in answer else 0


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
