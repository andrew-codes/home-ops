#!/usr/bin/python3 -I
"""Finds the new drive of pve-node-2 on the node itself, for the job pve-node-2:disk-sync and for the play that gives the
drive its storage (apps/pve/src/deploy/vm-drive.yml). Prints one line of JSON.

    measure <seconds of each part> <MiB of load a second> <seconds for the look> <seconds for the test after it>
        <seconds of silence on stdin until it is ended>
              Times small synced writes as etcd makes them, first alone, then beside a steady load.
    measured  Which drive a test measured to its end, and its `state` then. Writes nothing.
    give <state> <command>
              Runs the command when that drive is still in this state, with the drive's path in place of {}.
    which     Which drive is the new one, and the path it has now.

The drive is the one that calls itself a WD_BLACK SN850X of 2 TB. Linux gives the path and the number of a drive to
whichever it finds there, so the drive is opened by its lasting identity, and asked for its model and identity again once
it is held.

`measure` and `measured` read the whole drive first. Each byte has to be a zero, but for the mark that a whole test of this
very drive leaves. Any other byte is somebody's, and then nothing is written. They also stop when the drive has a partition,
or when somebody wrote on it during that read. Nothing keeps other programs from writing on the drive after the last check,
so nobody else may use it until the test or the command has ended."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
import errno
import glob
import json
import mmap
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import threading
import time

# The one with a heatsink names itself HS.
MODEL = re.compile('WD_BLACK SN850X (HS )?2000GB')
# What the kernel knows of a drive, by its number, and udev's name of each NVMe drive that goes with the drive's identity.
FACTS = '/sys/dev/block/'
NAMES = '/dev/disk/by-id/nvme-'
# The name of this start of the node.
BOOT = '/proc/sys/kernel/random/boot_id'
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
# How long a test that lost its connection has to put the zeros back. A drive that hangs would keep it for longer.
CLEAR_SECONDS = 5
# What one read of the look takes, and after how much it stops when something was found.
LOOK_BYTES, LOOK_STRETCH = 4 * MIB, 256 * MIB
# The seconds for a look at 2 TB. PCIe 3.0 lets it end in about 11 minutes.
LOOK_LIMIT = 1500

# Set once the job or its connection is gone.
GONE = threading.Event()


class Stopped(Exception):
    """There is no result. The text goes to the job or the play."""


def leave_with_the_connection(silent):
    """Ends the test when the job or its connection is gone. sshd sends no signal then: it closes stdin, or, when the
    network drops everything, does nothing at all. So the job writes to stdin every second, and silence ends it."""
    # Not through sys.stdin, whose lock a thread still waiting in it would hold when Python shuts down.
    while select.select([0], [], [], silent)[0] and os.read(0, 4096):
        pass
    GONE.set()
    time.sleep(CLEAR_SECONDS)
    os._exit(1)


def number(device):
    return '%d:%d' % (os.major(device.st_rdev), os.minor(device.st_rdev))


def fact(number, name):
    """What the kernel says of the drive that has this number now."""
    return Path(FACTS + number, name).read_text().strip()


def new_drive():
    """The identity of the new drive, once it is certain that one drive alone can be it."""
    found = []
    for number in os.listdir(FACTS):
        try:
            # Only an NVMe drive can have the whole name: the kernel keeps 16 characters of the model of a SATA or USB one.
            if MODEL.fullmatch(fact(number, 'device/model')):
                found.append(number)
        except FileNotFoundError:  # A partition, or a device without a model.
            pass
    if len(found) != 1:
        raise Stopped('%d drives can be the new one' % len(found))
    with suppress(OSError):
        if wwid := fact(found[0], 'wwid'):
            return wwid
    raise Stopped('the new drive has no identity')


def certain(device, wwid):
    """Stops unless this is a drive of that model with that identity. Its name can lead to another drive than when it was
    made, and its number can have gone to another one since the model or the identity was read."""
    if not (stat.S_ISBLK(device.st_mode) and MODEL.fullmatch(fact(number(device), 'device/model'))
            and fact(number(device), 'wwid') == wwid):
        raise Stopped('the drive is another one now')


def hold(wwid, access):
    """Opens the drive that has this identity, for this process alone. The kernel refuses it while a file system, LVM or
    RAID has the drive or a partition of it, and refuses those until the first of the two files is closed."""
    file = os.open(NAMES + wwid, access | os.O_EXCL)
    certain(os.fstat(file), wwid)
    # Past the page cache, or the look would fill the node's memory and each fdatasync of the small writes would write the
    # load out too.
    return file, os.open('/proc/self/fd/%d' % file, access | os.O_DIRECT)


def mark(wwid):
    """What a whole test leaves on the drive. The text comes last, so a mark that was cut short is none."""
    return ('home-ops disk-sync test of %s: measured to its end' % wwid).encode().rjust(MARK_BYTES, b'\0')


def read_whole(file, block, offset):
    if os.preadv(file, [block], offset) != len(block):
        raise Stopped('a read was cut short')


def only_zeros(direct, start, end):
    zeros = bytes(LOOK_BYTES)

    def one_read(at):
        length = min(LOOK_BYTES, end - at)
        # Direct I/O needs memory aligned to the drive's blocks, which a mapping is.
        block = mmap.mmap(-1, LOOK_BYTES)
        read_whole(direct, memoryview(block)[:length], at)
        return block[:length] == zeros[:length]

    # Two at once: the drive reads for one while the other is compared, and 2 TB take half the time.
    with ThreadPoolExecutor(2) as pool:
        return all(all(pool.map(one_read, range(stretch, min(stretch + LOOK_STRETCH, end), LOOK_BYTES)))
                   for stretch in range(start, end, LOOK_STRETCH))


def writes(direct):
    """What stays the same as long as nobody writes on the drive: this start of the node, the number of times that the kernel
    had found a drive when it found this one, and the sectors that were written and discarded since then. The kernel counts
    those from zero again when the node restarts, or when the drive was taken out and put back."""
    facts = FACTS + number(os.fstat(direct))
    # Somebody set the drive up, also when no byte of it says so any more.
    if glob.glob(facts + '/*/partition'):
        raise Stopped('the drive has a partition')
    # What still waits in the node's memory counts only once it is on its way to the drive.
    os.fsync(direct)
    boot, found, counts = (Path(fact).read_text().split() for fact in (BOOT, facts + '/diskseq', facts + '/stat'))
    return ' '.join(boot + found + [counts[6], counts[13]])


def look(direct, wwid):
    """Whether a whole test of this very drive left its mark, on a drive that has nothing else on it, and the count of
    writes that stays the same as long as this is true."""
    count = writes(direct)
    with mmap.mmap(-1, MARK_BYTES) as block:
        read_whole(direct, block, PLACE)
        held = block[:]
    size = os.lseek(direct, 0, os.SEEK_END)
    if not (held in (mark(wwid), bytes(MARK_BYTES)) and only_zeros(direct, 0, PLACE)
            and only_zeros(direct, PLACE + MARK_BYTES, size)):
        raise Stopped('the drive is not blank')
    # A program that asks for no claim can write on the drive behind the place that is being read.
    if writes(direct) != count:
        raise Stopped('something wrote on the drive meanwhile')
    return held == mark(wwid), count


def wait_until(due):
    if GONE.is_set():
        raise Stopped('the connection is gone')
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
    times, record = [], os.urandom(RECORD_BYTES)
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
    # From here on no earlier test counts, also when this one is stopped.
    write_whole(file, bytes(MARK_BYTES), PLACE)
    os.fdatasync(file)
    try:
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
    finally:
        # The place held nothing at the look. What somebody else wrote in it since is erased too.
        write_whole(file, bytes(AREA), PLACE)
        os.fdatasync(file)
    # The connection can still go before the mark is on the drive. So the mark says that the test came to its end, and only
    # the job knows whether it got the answer.
    wait_until(0)
    write_whole(file, mark(wwid), PLACE)
    os.fdatasync(file)
    return answer


def which():
    wwid = new_drive()
    path = os.path.realpath(NAMES + wwid)
    certain(os.stat(path), wwid)
    return {'path': path}


def state(wwid, count):
    return '%s %s' % (wwid, count)


def measured(look_limit=LOOK_LIMIT):
    signal.alarm(look_limit)
    wwid = new_drive()
    came, count = look(hold(wwid, os.O_RDONLY)[1], wwid)
    if not came:
        raise Stopped('no test measured this drive')
    return {'state': state(wwid, count), **which()}


def give(seen, *command):
    wwid = new_drive()
    file, direct = hold(wwid, os.O_RDONLY)
    if state(wwid, writes(direct)) != seen:
        raise Stopped('this is not the drive that was read or something wrote on it since')
    path = os.readlink('/proc/self/fd/%d' % direct)
    # The command needs the drive for itself. It gets the other file, which so stays open until it has ended, also when this
    # process is killed: as long as anything has a drive open, Linux gives its path and its number to no other one.
    os.close(file)
    done = subprocess.run([path if word == '{}' else word for word in command], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, pass_fds=[direct])
    return {'status': done.returncode, 'said': done.stdout.strip()}


def main(what, *settings):
    try:
        if what != 'give':
            settings = map(int, settings)
        answer = {'measure': measure, 'measured': measured, 'give': give, 'which': which}[what](*settings)
    except Stopped as reason:
        answer = {'stopped': str(reason)}
    except OSError as error:
        answer = {'stopped': 'the drive is in use' if error.errno == errno.EBUSY
                  else errno.errorcode.get(error.errno, 'OSError')}
    print(json.dumps(answer))
    return 1 if 'stopped' in answer else 0


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
