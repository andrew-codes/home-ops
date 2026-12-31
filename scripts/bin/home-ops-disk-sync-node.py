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
whichever it finds there, so the drive is opened by its lasting identity, and asked for it again once it is held.

`measure` and `measured` read the whole drive first. Each byte has to be a zero, but for the mark that a whole test of this
very drive leaves. Any other byte is somebody's, and then nothing is written. From before that read to its last write,
`measure` has the kernel refuse every other program that would open the drive to write. `give` does so from before it
compares the state until the command has ended."""
from concurrent.futures import ThreadPoolExecutor
import ctypes
import errno
import glob
import json
import mmap
import os
import re
import select
import signal
import stat
import struct
import subprocess
import sys
import threading
import time

# The one with a heatsink names itself HS.
MODEL = re.compile('WD_BLACK SN850X (HS )?2000GB')
# What the kernel knows of a drive, by its number, and udev's name of each NVMe drive that goes with the drive's identity.
FACTS = '/sys/dev/block/'
NAMES = '/dev/disk/by-id/nvme-'
# The top of the groups that hold every process of the node (cgroup v2).
GROUPS = '/sys/fs/cgroup'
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


def bpf(command, *layout):
    """The bpf(2) call, for which Python has no function."""
    given = struct.pack(*layout)
    number = {'x86_64': 321, 'aarch64': 280}[os.uname().machine]
    answer = ctypes.CDLL(None).syscall(number, command, given, len(given))
    if answer < 0:
        raise Stopped('the kernel did not keep others out')
    return answer


def keep_others_out(device, own=0):
    """Until every process that has the returned file closed it, the kernel lets no process open this drive to write, but
    those of the group with the number `own`. That also ends when they are killed. Files that are open already go on.

    An exclusive claim does not do that: it refuses only those who ask for one too. This is the rule by which the kernel
    keeps a container from the drives of its host, laid on the group that holds all others. It is asked each time that
    anything opens a drive by its number, also by another name and for a mount or for LVM."""
    major, minor = os.major(device.st_rdev), os.minor(device.st_rdev)
    a_drive_to_write = 4 << 16 | 1
    # The instructions, as linux/bpf.h has them: code, registers, offset and number. An offset counts from the next one.
    steps = (
        (0x61, 0x12, 0, 0), (0x61, 0x13, 4, 0), (0x61, 0x14, 8, 0),  # What is opened and how, its major and its minor.
        (0x55, 0x03, 9, major), (0x55, 0x04, 8, minor),  # Another device: allow.
        (0x57, 0x02, 0, a_drive_to_write), (0x55, 0x02, 6, a_drive_to_write),  # Not a drive, or not to write: allow.
        (0x85, 0, 0, 80),  # The number of the group of the process that opens it.
        (0x18, 0x01, 0, own & 0xffffffff), (0, 0, 0, own >> 32), (0x1d, 0x10, 2, 0),  # The own group: allow.
        (0xb7, 0, 0, 0), (0x95, 0, 0, 0),  # Refuse.
        (0xb7, 0, 0, 1), (0x95, 0, 0, 0))  # Allow.
    program = ctypes.create_string_buffer(b''.join(struct.pack('<BBhI', *step) for step in steps))
    terms = ctypes.create_string_buffer(b'GPL')
    # BPF_PROG_LOAD of a BPF_PROG_TYPE_CGROUP_DEVICE, and BPF_LINK_CREATE. A link ends with its last open file, which an
    # attached program does not.
    loaded = bpf(5, '<IIQQIIQII16sII', 15, len(steps), ctypes.addressof(program), ctypes.addressof(terms), 0, 0, 0, 0, 0,
                 b'keep_others_out', 0, 6)
    everybody = os.open(GROUPS, os.O_RDONLY)
    try:
        return bpf(28, '<IIII', loaded, everybody, 6, 0)
    finally:
        os.close(everybody)
        os.close(loaded)


def own_group():
    """The number of the group that the node made for this connection. A command and all it starts stay in it."""
    with open('/proc/self/cgroup') as groups:
        path = groups.read().strip().rpartition('::')[2]
    # Any other group can hold processes that have nothing to do with this one.
    if not re.search(r'/session-[^/]+\.scope$', path):
        raise Stopped('this connection has no group of its own')
    return os.stat(GROUPS + path).st_ino


def opened_to_write(device):
    """Whether another process has this drive open to write, so from before others were kept out."""
    for file in glob.iglob('/proc/[0-9]*/fd/*'):
        try:
            found = os.stat(file)
            if (stat.S_ISBLK(found.st_mode) and found.st_rdev == device.st_rdev
                    and file.split('/')[2] != str(os.getpid())):
                with open(file.replace('/fd/', '/fdinfo/')) as about:
                    if int(re.search(r'flags:\s*(\d+)', about.read())[1], 8) & os.O_ACCMODE != os.O_RDONLY:
                        return True
        except OSError:  # The process ended or closed the file meanwhile.
            continue
    return False


def number(device):
    return '%d:%d' % (os.major(device.st_rdev), os.minor(device.st_rdev))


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


def certain(device, wwid):
    """Stops unless this is the drive with that identity. Its name can lead to another drive than when it was made, also to
    one with the same path and number."""
    if not stat.S_ISBLK(device.st_mode) or identity(number(device))[1] != wwid:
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


def only_zeros(direct, start, end):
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


def writes(direct):
    """The sectors that anybody wrote on the drive and discarded since the node started, as the kernel counts them. The
    count is final once others are kept out."""
    device = os.fstat(direct)
    # Before the count: what such a process writes later would be in no count.
    if opened_to_write(device):
        raise Stopped('another program can write on the drive')
    # What still waits in the node's memory counts only once it is on its way to the drive.
    os.fsync(direct)
    with open(FACTS + number(device) + '/stat') as fact:
        counts = fact.read().split()
    return '%s %s' % (counts[6], counts[13])


def look(direct, wwid):
    """Whether a whole test of this very drive left its mark, on a drive that has nothing else on it, and the count of
    writes that stays the same as long as this is true."""
    count = writes(direct)
    with mmap.mmap(-1, MARK_BYTES) as block:
        os.preadv(direct, [block], PLACE)
        held = block[:]
    size = os.lseek(direct, 0, os.SEEK_END)
    if not (held in (mark(wwid), bytes(MARK_BYTES)) and only_zeros(direct, 0, PLACE)
            and only_zeros(direct, PLACE + MARK_BYTES, size)):
        raise Stopped('the drive is not blank')
    # Somebody can have written behind the place that was being read, and closed the drive again.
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
    # Not even for this process: both its files are open.
    keep_others_out(os.fstat(direct))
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
        # The place held nothing at the look and nobody else could write since, so all that is in it is from this test.
        write_whole(file, bytes(AREA), PLACE)
        os.fdatasync(file)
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
    kept_out = keep_others_out(os.fstat(direct), own_group())
    if state(wwid, writes(direct)) != seen:
        raise Stopped('this is not the drive that was read or something wrote on it since')
    path = os.readlink('/proc/self/fd/%d' % direct)
    # The command needs the drive for itself. It gets the other two files, which so stay open until it has ended, also when
    # this process is killed: until then others are kept out, and Linux gives the path and the number of a drive that
    # anything has open to no other one.
    os.close(file)
    done = subprocess.run([path if word == '{}' else word for word in command], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, pass_fds=[direct, kept_out])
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
