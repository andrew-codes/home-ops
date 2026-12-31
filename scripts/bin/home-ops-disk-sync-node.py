#!/usr/bin/python3 -I
"""Finds the new drive of pve-node-2 on the node itself, for the job pve-node-2:disk-sync and for the play that gives the
drive its storage (apps/pve/src/deploy/vm-drive.yml). Prints one line of JSON.

    measure <seconds of each part> <MiB of load a second> <seconds for the look> <seconds for the test after it>
        <seconds of silence on stdin until it is ended>
              Times small synced writes as etcd makes them, first alone, then beside a steady load.
    measured  Which drive a test measured to its end. Writes nothing.
    which     Which drive is the new one, without opening it.

The drive is the one that calls itself a WD_BLACK SN850X of 2 TB. Linux gives the path and the number of a drive to
whichever it finds there, so the drive is opened by its lasting identity, and asked for it again once it is held.

`measure` and `measured` read the whole drive first. All of it has to read as zeros but the one place a test writes in,
and that place too, unless it begins with the mark that a test left there on this very drive. So no byte that somebody
else wrote is ever written over."""
from concurrent.futures import ThreadPoolExecutor
import errno
import json
import mmap
import os
import re
import select
import signal
import stat
import sys
import threading
import time

# The one with a heatsink names itself HS.
MODEL = re.compile('WD_BLACK SN850X (HS )?2000GB')
# What the kernel knows of a drive, by its number, and udev's name of each NVMe drive that goes with the drive's identity.
FACTS = '/sys/dev/block/'
NAMES = '/dev/disk/by-id/nvme-'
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
# Where a test writes, and all it can write in: its mark, the load and the records of two minutes. A later test takes the
# same place.
PLACE, AREA = 128 * MIB, 80 * MIB
# The mark takes one block, and the first MiB of the place is kept for it.
MARK_BYTES = 4096
STARTED, MEASURED = 'started', 'measured to its end'
# What one read of the look takes, and after how much it stops when something was found.
LOOK_BYTES, LOOK_STRETCH = 4 * MIB, 256 * MIB


class Stopped(Exception):
    """There is no result. The text goes to the job or the play."""


def leave_with_the_connection(silent):
    """Ends this process when the job or its connection is gone. sshd sends no signal then: it closes stdin, or, when
    the network drops everything, does nothing at all. So the job writes to stdin every second, and silence ends it."""
    # Not through sys.stdin, whose lock a thread still waiting in it would hold when Python shuts down.
    while select.select([0], [], [], silent)[0] and os.read(0, 4096):
        pass
    os._exit(1)


def identity(number):
    """The model and the lasting identity of the drive that has this number now."""
    facts = []
    for name in ('device/model', 'wwid'):
        with open(FACTS + number + '/' + name) as fact:
            facts.append(fact.read().strip())
    return facts


def new_drive():
    """The identity of the new drive, once it is certain that one drive alone can be it."""
    found = []
    for number in os.listdir(FACTS):
        try:
            model, wwid = identity(number)
        except OSError:  # A partition, or no NVMe drive.
            continue
        if MODEL.fullmatch(model):
            found.append(wwid)
    if len(found) != 1:
        raise Stopped('%d drives can be the new one' % len(found))
    return found[0]


def hold(wwid, access):
    """Opens the drive that has this identity, for this process alone. The kernel refuses it while a file system, LVM or
    RAID has the drive or a partition of it, and refuses those until this process ends."""
    file = os.open(NAMES + wwid, access | os.O_EXCL)
    held = os.fstat(file)
    # The name can lead to another drive than when it was made, also to one with the same path and number.
    if not stat.S_ISBLK(held.st_mode) or identity('%d:%d' % (os.major(held.st_rdev), os.minor(held.st_rdev)))[1] != wwid:
        raise Stopped('the drive is another one now')
    # Past the page cache, or the look would fill the node's memory and each fdatasync of the small writes would write the
    # load out too.
    return file, os.open('/proc/self/fd/%d' % file, access | os.O_DIRECT)


def mark(wwid, state):
    return ('home-ops disk-sync test of %s: %s' % (wwid, state)).encode().ljust(MARK_BYTES, b'\0')


def reads_as_zeros(direct, start, end):
    zeros = bytes(LOOK_BYTES)

    def one_read(at):
        length = min(LOOK_BYTES, end - at)
        # Direct I/O needs memory aligned to the drive's blocks, which a mapping is.
        block = mmap.mmap(-1, LOOK_BYTES)
        if os.preadv(direct, [memoryview(block)[:length]], at) != length:
            raise Stopped('a read was cut short')
        return block[:length] == zeros[:length]

    # Two at once: the drive reads for one while the other is compared, and 2 TB take half the time.
    with ThreadPoolExecutor(2) as pool:
        return all(all(pool.map(one_read, range(stretch, min(stretch + LOOK_STRETCH, end), LOOK_BYTES)))
                   for stretch in range(start, end, LOOK_STRETCH))


def look(direct, wwid):
    """How far a test of this very drive came, or None on a drive that has nothing on it at all."""
    with mmap.mmap(-1, MARK_BYTES) as block:
        os.preadv(direct, [block], PLACE)
        came = next((state for state in (STARTED, MEASURED) if block[:] == mark(wwid, state)), None)
    size = os.lseek(direct, 0, os.SEEK_END)
    if not (reads_as_zeros(direct, 0, PLACE) and reads_as_zeros(direct, PLACE + AREA, size)
            and (came or reads_as_zeros(direct, PLACE, PLACE + AREA))):
        raise Stopped('the drive is not blank')
    return came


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


def sync_times(file, log, start, seconds):
    """The microseconds from when each sync was due until it was done.

    Each is one write and one flush of the drive, which is what the limit on a sync of etcd's log counts. A file system
    in a VM can add a flush of its journal, which this leaves out: on Linux 6.8, ext4 did so for 56 of 100 syncs of this
    size.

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
        write_whole(file, record, log + number * RECORD_BYTES)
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


def measure(seconds, mib_per_second, look_limit, limit, silent):
    # The signal's default action ends the process, whatever its threads are doing outside the kernel.
    signal.alarm(look_limit)
    threading.Thread(target=leave_with_the_connection, args=(silent,), daemon=True).start()
    area = PLACE + MIB
    log, records = area + LOAD_AREA, 2 * seconds * SYNCS_PER_SECOND * RECORD_BYTES
    if log + records > PLACE + AREA:
        raise Stopped('the test is too long for its place')
    wwid = new_drive()
    file, direct = hold(wwid, os.O_RDWR)
    look(direct, wwid)
    signal.alarm(limit)
    # On the drive before any other byte, so that whatever ends this test, the next one knows what it left.
    write_whole(file, mark(wwid, STARTED), PLACE)
    os.fdatasync(file)
    # Into the page cache, or each small write would first read the rest of its block from the drive.
    for at in range(log, log + records, MIB):
        os.pread(file, MIB, at)
    block = mmap.mmap(-1, MIB)
    block.write(os.urandom(MIB))
    alone = sync_times(file, log, time.perf_counter(), seconds)
    with ThreadPoolExecutor(1) as pool:
        start = time.perf_counter()
        load = pool.submit(write_load, direct, block, area, start + seconds, pace(mib_per_second))
        loaded = sync_times(file, log + records // 2, start, seconds)
        answer = {'alone': alone, 'loaded': loaded, 'load_bytes': load.result()}
    write_whole(file, mark(wwid, MEASURED), PLACE)
    os.fdatasync(file)
    return answer


def which(wwid):
    """The name that goes with the drive and the path that it has now."""
    return {'name': NAMES + wwid, 'path': os.path.realpath(NAMES + wwid)}


def measured():
    wwid = new_drive()
    if look(hold(wwid, os.O_RDONLY)[1], wwid) != MEASURED:
        raise Stopped('no test measured this drive')
    return which(wwid)


def main(what, *settings):
    try:
        answer = {'measure': measure, 'measured': measured, 'which': lambda: which(new_drive())}[what](*map(int, settings))
    except Stopped as reason:
        answer = {'stopped': str(reason)}
    except OSError as error:
        answer = {'stopped': 'the drive is in use' if error.errno == errno.EBUSY
                  else errno.errorcode.get(error.errno, 'OSError')}
    print(json.dumps(answer))
    return 1 if 'stopped' in answer else 0


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
