#!/usr/bin/python3 -I
"""What home-ops-disk-sync.py runs on the node: times small synced writes as etcd makes them, first alone, then beside
a steady load, and prints the times as one line of JSON.

    home-ops-disk-sync-node.py <blank drive> <its major:minor> <seconds of each part>
        <MiB of load a second> <seconds until it is ended> <seconds of silence on stdin until it is ended>

It writes on the drive itself, and only on one that nothing uses, whose first and last bytes read as zeros, and there
only where it reads as zeros too. So no byte that holds something is ever written over, whichever drive it is given. What
it wrote stays until the drive gets its storage: a later run takes the next place that reads as zeros."""
from concurrent.futures import ThreadPoolExecutor
import errno
import json
import mmap
import os
import select
import signal
import stat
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
# The load goes round and round in this much of the drive.
LOAD_AREA = 64 * MIB
# A partition table, LVM, RAID, ZFS and a file system each keep their own records within this much of a drive's start or
# end.
EDGE = 64 * MIB
# From one place the test may take to the next.
STEP = 1024 * MIB
# ext4's own block size.
BLOCK_BYTES = 4096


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


def reads_as_zeros(file, offset, length):
    return all(os.pread(file, MIB, at) == bytes(MIB) for at in range(offset, offset + length, MIB))


def blank_place(file, size, length):
    """Where on a blank drive the test may write."""
    if size < 2 * EDGE or not reads_as_zeros(file, 0, EDGE) or not reads_as_zeros(file, size - EDGE, EDGE):
        raise Stopped('the drive is not blank')
    for place in range(STEP, size - EDGE - length + 1, STEP):
        if reads_as_zeros(file, place, length):
            return place
    raise Stopped('the drive has no blank place left')


def sync_times(file, log, journal, start, seconds):
    """The microseconds from when each sync was due until it was done.

    Each is two flushes of the drive. etcd's log is new space of a file, so ext4 follows a sync of it with a commit of
    its journal, which the drive has to flush too. Counted on Linux 6.8, ext4 did so for 56 of 100 syncs of this size, so
    this asks for a little more than etcd in a VM does.

    From when it was due, not from its own start: while the drive stalls, the syncs that etcd would have asked for in
    that time wait too, and each of them counts. A time is never shorter than the fdatasync itself, which is what
    etcd's own metric holds."""
    record, commit = os.urandom(RECORD_BYTES), os.urandom(BLOCK_BYTES)
    times = []
    for number in range(seconds * SYNCS_PER_SECOND):
        due = start + number / SYNCS_PER_SECOND
        wait_until(due)
        if time.perf_counter() >= start + seconds + LATE_SECONDS:
            break
        write_whole(file, record, log + number * RECORD_BYTES)
        os.fdatasync(file)
        write_whole(file, commit, journal + number * BLOCK_BYTES % MIB)
        os.fdatasync(file)
        times.append(int((time.perf_counter() - due) * 1000000))
    return times


def write_load(direct, block, area, end, turns):
    """Writes the load, one block a turn, until the time is over, and returns the bytes written."""
    written = 0
    for _ in turns:
        if time.perf_counter() >= end:
            return written
        write_whole(direct, block, area + written % LOAD_AREA)
        written += MIB


def measure(drive, number, seconds, mib_per_second):
    # The kernel gives a drive to one holder at a time. It refuses this while a file system, LVM or RAID has the drive or
    # a partition of it, and refuses those until this process ends.
    file = os.open(drive, os.O_RDWR | os.O_EXCL)
    # The name can be another drive's since the job looked.
    if not stat.S_ISBLK(os.fstat(file).st_mode) or os.fstat(file).st_rdev != os.makedev(*map(int, number.split(':'))):
        raise Stopped('the drive is another one now')
    logs = 2 * seconds * SYNCS_PER_SECOND * RECORD_BYTES
    # Whole MiB, so that the check covers every block the test writes. It also leaves them in the page cache, or each
    # small write would first read the rest of its block from the drive.
    journal = blank_place(file, os.lseek(file, 0, os.SEEK_END), MIB + LOAD_AREA + -(-logs // MIB) * MIB)
    area = journal + MIB
    log = area + LOAD_AREA
    # Past the page cache, or each fdatasync of the small writes would write the load out too.
    direct = os.open('/proc/self/fd/%d' % file, os.O_WRONLY | os.O_DIRECT)
    # Direct I/O needs memory aligned to the drive's blocks, which a mapping is.
    block = mmap.mmap(-1, MIB)
    block.write(os.urandom(MIB))
    alone = sync_times(file, log, journal, time.perf_counter(), seconds)
    with ThreadPoolExecutor(1) as pool:
        start = time.perf_counter()
        load = pool.submit(write_load, direct, block, area, start + seconds, pace(mib_per_second))
        loaded = sync_times(file, log + logs // 2, journal, start, seconds)
        return {'alone': alone, 'loaded': loaded, 'load_bytes': load.result()}


def main(drive, number, seconds, mib_per_second, limit, silent):
    # The signal's default action ends the process, whatever its threads are doing outside the kernel.
    signal.alarm(int(limit))
    threading.Thread(target=leave_with_the_connection, args=(int(silent),), daemon=True).start()
    try:
        answer = measure(drive, number, int(seconds), int(mib_per_second))
    except Stopped as reason:
        answer = {'stopped': str(reason)}
    except OSError as error:
        answer = {'stopped': errno.errorcode.get(error.errno, 'OSError')}
    print(json.dumps(answer))
    return 1 if 'stopped' in answer else 0


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
