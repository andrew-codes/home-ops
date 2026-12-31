"""Runs inside home-ops-disk-sync.test.sh's container.

HOO-1558's goal: the job "can target only a separately installed VM storage drive on pve, chosen in a way that cannot hit
the Sabrent or any drive that holds data", with "the limits HOO-1123 agreed, alone and under load". Andrew's choice after a
review of that: "Isolate the drive so only the test or setup can write". HOO-1163's goal: "an unreadable or missing result
fails". The node's sshd is the stand-in of home-ops-pve-read-container.py. The program on the node is the real one, on a loop
device of the kernel's, whose identity a stand-in sysfs tells; a preloaded library stands for a slow or failing drive, and
kills the program or puts another drive in its place at a chosen step."""
from contextlib import contextmanager, suppress
import ctypes
import errno
import fcntl
from importlib.machinery import SourceFileLoader
import itertools
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

nodes = SourceFileLoader("nodes", str(Path(__file__).with_name("home-ops-pve-read-container.py"))).load_module()
SCRIPT = "/source/scripts/bin/home-ops-disk-sync.py"
JOB = SourceFileLoader("disk_sync", SCRIPT).load_module()
NODE = JOB.ON_NODE
ENVIRONMENT = nodes.FIXTURE / "node-environment"
SLOW_DRIVE = nodes.FIXTURE / "slow-drive.so"
KEPT = Path("/root/.local/state/home-ops/disk-sync")
MIB = 1024 ** 2
# The path of the new drive in the stand-in node, and what the drive says it is. The WD Black's own form.
NEW, MODEL, WWID = "/dev/nvme1n1", "WD_BLACK SN850X 2000GB", "eui.e8238fa6bf530001001b448b41000001"
# Where the kernel keeps what drives say they are, and udev their lasting names.
FACTS, NAMES = Path("/sys/dev/block"), Path("/dev/disk/by-id")
# The files that hold the bytes of the loop devices.
STORE = Path("/var/lib/drive")
# The numbers of loop devices that are for these tests alone, from home-ops-loop-devices.sh.
FIRST, LAST = map(int, os.environ["LOOP_DEVICES"].split("-"))
LOOPS = range(FIRST, LAST + 1)
# How the name of a drive's file begins. The number of this run is in it (packages/test-leftovers/leftovers.py), and the
# kernel tells each loop device's file, so the next run can tell what a killed one left.
OWN = "disk-sync-test.%s."
OUR = OWN % os.environ["HOME_OPS_TEST_RUN"]
# What Linux says of a device that is not there. Two runs can remove what a third one left.
GONE = errno.ENXIO, errno.ENODEV
# The groups that the node makes for two connections. The tests are in the first one, and somebody else in the other.
SESSION, ANOTHER = (Path("/sys/fs/cgroup/user.slice/user-0.slice/session-%d.scope" % number) for number in (1, 2))
# All of a drive, and the one place in it that a test may write.
SIZE = 256 * MIB
PLACE, PLACE_END = 128 * MIB, 208 * MIB

# Starts the job with some of its settings changed: a short part, and limits a busy computer cannot reach by itself.
START = """
import json, sys
from importlib.machinery import SourceFileLoader
job = SourceFileLoader("job", sys.argv[1]).load_module()
for name, value in json.loads(sys.argv[2]).items():
    setattr(job, name, value)
sys.exit(job.main())
"""
SHORT = {"SECONDS": 1, "LOOK": 60, "LIMIT": 30, "SLOW": 5000000, "STALLED": 10000000, "LEAST_LOAD": 10}

# SYNC_US is how long each fdatasync takes, and SLOW="from:to:us" how long those from one count to another take.
# KILL_AT="function:count" kills the process as soon as that call of the function has been made. The writes of 1 MiB are
# counted apart from the smaller ones: HOLD="size:count" makes one take 512 ms, and CUT="size:count" writes only half of
# one when it has that size. WRITES names a file that gets two microseconds for each write of 1 MiB: when its thread last
# read the clock, and when it began. READ_US is how much longer each read of the look takes. SWAP="file>file" puts one
# file in the place of another when the drive is opened by its lasting name.
SLOW_DRIVE_SOURCE = r"""
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

static int told(const char *variable, const char *what, int count) {
  const char *at = getenv(variable);
  size_t length = strlen(what);
  return at && !strncmp(at, what, length) && at[length] == ':' && atoi(at + length + 1) == count;
}

static void made(const char *function, int count) {
  if (told("KILL_AT", function, count)) raise(SIGKILL);
}

static __thread long long last_read;

int clock_gettime(clockid_t clock, struct timespec *now) {
  int failed = syscall(SYS_clock_gettime, clock, now);
  if (!failed && clock == CLOCK_MONOTONIC) last_read = now->tv_sec * 1000000LL + now->tv_nsec / 1000;
  return failed;
}

int fdatasync(int file) {
  static atomic_int calls;
  int count = ++calls, from, to, slow;
  long us = getenv("SYNC_US") ? atol(getenv("SYNC_US")) : 1000;
  if (getenv("SLOW") && sscanf(getenv("SLOW"), "%d:%d:%d", &from, &to, &slow) == 3 && count >= from && count <= to) us = slow;
  usleep(us);
  made("fdatasync", count);
  return 0;
}

ssize_t preadv64v2(int file, const struct iovec *to, int count, off64_t offset, int flags) {
  ssize_t (*real)(int, const struct iovec *, int, off64_t, int) = dlsym(RTLD_NEXT, "preadv64v2");
  if (getenv("READ_US")) usleep(atol(getenv("READ_US")));
  return real(file, to, count, offset, flags);
}

int open64(const char *path, int flags, ...) {
  int (*real)(const char *, int, ...) = dlsym(RTLD_NEXT, "open64");
  va_list more;
  va_start(more, flags);
  mode_t mode = va_arg(more, mode_t);
  va_end(more);
  if (getenv("SWAP") && !strncmp(path, "/dev/disk/by-id/", 16)) {
    char *from = strdup(getenv("SWAP")), *to = strchr(from, '>');
    *to++ = 0;
    rename(from, to);
  }
  return real(path, flags, mode);
}

ssize_t pwrite64(int file, const void *from, size_t size, off64_t offset) {
  static atomic_int calls, of_syncs, of_load;
  ssize_t (*real)(int, const void *, size_t, off64_t) = dlsym(RTLD_NEXT, "pwrite64");
  int count = size == 1 << 20 ? ++of_load : ++of_syncs;
  char what[32];
  sprintf(what, "%zu", size);
  if (getenv("WRITES") && size == 1 << 20) {
    struct timespec now;
    long long turn = last_read;
    clock_gettime(CLOCK_MONOTONIC, &now);
    int log = open(getenv("WRITES"), O_WRONLY | O_CREAT | O_APPEND, 0600);
    dprintf(log, "%lld %lld\n", turn, last_read);
    close(log);
  }
  if (told("HOLD", what, count)) usleep(512000);
  ssize_t written = real(file, from, told("CUT", what, count) ? size / 2 : size, offset);
  made("pwrite", ++calls);
  return written;
}
"""


def setUpModule():
    nodes.setUpModule()
    source = SLOW_DRIVE.with_suffix(".c")
    source.write_text(SLOW_DRIVE_SOURCE)
    subprocess.run(["gcc", "-shared", "-fPIC", "-o", str(SLOW_DRIVE), str(source), "-ldl"], check=True)
    for folder in (NAMES, SESSION, ANOTHER):
        folder.mkdir(parents=True, exist_ok=True)
    enter(SESSION)
    remove_left(os.environ["ENDED_RUNS"].split())
    # What every node has besides: the drive it starts from with a partition, and a SATA drive.
    say("259:0", "eui.6479a7fff0000001", "Sabrent Rocket 4.0 Plus")
    (FACTS / "259:1").mkdir()
    say("8:0", None, "WD_BLACK SN850X 2000GB")


def say(number, wwid, model):
    """What the kernel has of a drive. Only an NVMe drive has an identity here."""
    facts = FACTS / number
    shutil.rmtree(facts, ignore_errors=True)
    (facts / "device").mkdir(parents=True)
    # The kernel pads neither and ends both with a line feed.
    (facts / "device/model").write_text(model + "\n")
    if wwid:
        (facts / "wwid").write_text(wwid + "\n")


def make_node(name, number):
    Path(name).unlink(missing_ok=True)
    os.mknod(name, 0o600 | stat.S_IFBLK, number)


def ours(minor, owner):
    """Whether this loop device has a file of that run. One without a file can be anybody's."""
    try:
        return "/" + OWN % owner in Path("/sys/block/loop%d/loop/backing_file" % minor).read_text()
    except OSError:  # It has none, or it is gone.
        return False


@contextmanager
def loop(minor, access=os.O_RDONLY):
    """This loop device, opened by a name that no test has for it. It keeps its number and its file as long as it is open."""
    name = "/dev/by-number-%d" % minor
    make_node(name, os.makedev(7, minor))
    try:
        file = os.open(name, access)
    finally:
        os.unlink(name)
    try:
        yield file
    finally:
        os.close(file)


def control(request, minor):
    with open("/dev/loop-control", "r+b", buffering=0) as loops:
        fcntl.ioctl(loops, request, minor)


def remove(minor, owner):
    """Removes the loop device of a run, once nothing has it open. Linux keeps one that was added for good."""
    def gone():
        try:
            control(0x4C81, minor)  # LOOP_CTL_REMOVE
        except OSError as error:
            if error.errno == errno.EBUSY:
                return False
            if error.errno not in GONE:
                raise
        return True

    try:
        with loop(minor) as opened:
            if ours(minor, owner):
                fcntl.ioctl(opened, 0x4C01)  # LOOP_CLR_FD, which waits for the last file that is open.
    except OSError as error:
        if error.errno not in GONE:
            raise
    if not wait_for(gone):
        raise OSError("loop device %d is still in use" % minor)


def remove_left(ended):
    """Removes the loop devices that these runs left, and no other."""
    for minor in LOOPS:
        for owner in ended:
            if ours(minor, owner):
                remove(minor, owner)


def fit(name, file, partitions=False):
    """Makes a drive with these bytes, and returns its number. The file is not open to write in the end."""
    for minor in LOOPS:
        try:
            control(0x4C80, minor)  # LOOP_CTL_ADD
            make_node(name, os.makedev(7, minor))
            with open(name, "r+b", buffering=0) as opened:
                attach(opened, file, partitions)
            return minor
        except OSError as error:
            # The number is somebody else's, or still that of one that another run removes.
            if error.errno not in (errno.EEXIST, *GONE):
                raise
    raise OSError("no loop device is free")


def attach(opened, file, partitions=False):
    # LOOP_CONFIGURE with a struct loop_config, and LO_FLAGS_PARTSCAN.
    fcntl.ioctl(opened, 0x4C0A, struct.pack("<II52xI176x", file.fileno(), 512, 8 if partitions else 0) + bytes(64))


def new_file(size=SIZE):
    file = tempfile.NamedTemporaryFile(prefix=OUR, dir=STORE)
    file.truncate(size)
    return file


def fit_partitioned():
    """In a container of its own: a drive with a file system in its one partition, until the container is stopped. Prints the
    number of the drive, that of the partition, and the drive's file."""
    with new_file() as file:
        # One Linux partition of 32 MiB behind the first MiB.
        os.pwrite(file.fileno(), struct.pack("<446x4xB3xII48x2s", 0x83, 2048, 65536, b"\x55\xaa"), 0)
        subprocess.run(["mkfs.ext4", "-q", "-F", "-E", "offset=%d" % MIB, file.name, "32M"], check=True)
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
        minor = fit("/dev/fitted", file, partitions=True)
        partition = Path("/sys/block/loop%d/loop%dp1/dev" % (minor, minor)).read_text().strip()
        print(minor, partition, file.name, flush=True)
        signal.sigwait({signal.SIGTERM})
        remove(minor, os.environ["HOME_OPS_TEST_RUN"])


class Drive:
    """A drive fitted in the stand-in node, blank. With `fitted`, the number and the file of the one that fit_partitioned
    fitted."""

    def __init__(self, name=NEW, wwid=WWID, model=MODEL, fitted=None):
        self.name, self.wwid, self.fitted_here = name, None, not fitted
        if fitted:
            self.minor, self.bytes = int(fitted[0]), open(fitted[1], "rb")
            make_node(name, os.makedev(7, self.minor))
        else:
            self.bytes = new_file()
            self.minor = fit(name, self.bytes)
        self.identify(wwid, model)

    def identify(self, wwid, model=MODEL):
        """Makes it another drive with the same path and number, as when one is taken out and another one fitted."""
        if self.wwid:
            (NAMES / ("nvme-" + self.wwid)).unlink()
        self.wwid = wwid
        say(self.number(), wwid, model)
        kernel = Path("/sys/block/loop%d" % self.minor)
        for fact in (kernel / "stat", kernel / "diskseq", *kernel.glob(kernel.name + "p*")):
            (FACTS / self.number() / fact.name).symlink_to(fact)
        (NAMES / ("nvme-" + wwid)).symlink_to(self.name)

    def take_out(self):
        if self.fitted_here:
            remove(self.minor, os.environ["HOME_OPS_TEST_RUN"])
        Path(self.name).unlink()
        (NAMES / ("nvme-" + self.wwid)).unlink()
        shutil.rmtree(FACTS / self.number())

    def find_again(self):
        """The kernel finds the same drive anew, as after a restart of the node, or when it was pulled and put back."""
        self.take_out()
        wwid, self.wwid = self.wwid, None
        self.minor = fit(self.name, self.bytes)
        self.identify(wwid)

    def close(self):
        self.take_out()
        self.bytes.close()

    def number(self):
        return "7:%d" % self.minor

    def write(self, at, data=b"\1"):
        """As somebody who has no part in the test and asks for no claim."""
        with open(self.name, "r+b", buffering=0) as writer:
            os.pwrite(writer.fileno(), data, at)

    def read(self, at, length):
        with open(self.name, "rb", buffering=0) as reader:
            return os.pread(reader.fileno(), length, at)

    def written(self):
        """Each block of 4 KiB that was ever written, by its place, also with zeros."""
        with open(self.name, "rb", buffering=0) as reader:
            os.fsync(reader)
        found, end = {}, 0
        with suppress(OSError):  # No data after this place.
            while True:
                start = os.lseek(self.bytes.fileno(), end, os.SEEK_DATA)
                end = os.lseek(self.bytes.fileno(), start, os.SEEK_HOLE)
                for at in range(start - start % 4096, end, 4096):
                    found[at] = os.pread(self.bytes.fileno(), 4096, at)
        return found

    def used(self):
        """Each block that holds something."""
        return {at: block for at, block in self.written().items() if any(block)}

    def changed(self, before):
        """The first places that hold something else than before. unittest would take minutes to compare the bytes."""
        after = self.used()
        return [at for at in sorted(before.keys() | after.keys()) if before.get(at) != after.get(at)][:3]

    def holders(self):
        """The processes that have the drive open, but this one."""
        found = set()
        for link in Path("/proc").glob("[0-9]*/fd/*"):
            with suppress(OSError):
                if os.readlink(link) == self.name:
                    found.add(int(link.parts[2]))
        return found - {os.getpid()}


def wait_for(what, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if what():
            return True
        time.sleep(0.01)
    return False


class SentToTheNode(nodes.OnNodes):
    def setUp(self):
        super().setUp()
        self.drive = Drive()
        self.addCleanup(lambda: self.drive.close())

    def fit_another(self):
        """A drive that no run has written on."""
        self.drive.close()
        self.drive = Drive()

    def assertSentOnly(self, *settings):
        """The one program with these settings, to pve-node-2 alone."""
        program = ["/usr/bin/python3", "-I", "-c", JOB.PROGRAM.read_text(), "measure", *settings]
        self.assertEqual([(node, shlex.split(line)) for node, line in self.sent()], [("pve-node-2", program)])


def enter(group):
    (group / "cgroup.procs").write_text("0")


def program(what, *more, first=None, **drive):
    """The program, with a connection that stays. `drive` is as in DiskSync.start, and `first` is what its process does
    before."""
    return subprocess.Popen(["/usr/bin/python3", "-I", str(JOB.PROGRAM), what, *more], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, text=True,
                            env={**os.environ, **({"LD_PRELOAD": str(SLOW_DRIVE), **drive} if drive else {})},
                            preexec_fn=first)


def ask(what, *more, **how):
    """What it answers."""
    with program(what, *more, **how) as running:
        said = running.stdout.read()
    return running.returncode, json.loads(said or "{}")


# Tries to write on the drive for each line it gets, and says what came of it.
SOMEBODY = """
import os, sys
for name in sys.stdin:
    try:
        file = os.open(name.strip(), os.O_RDWR)
        os.pwrite(file, b"somebody's file", 100 << 20)
        os.close(file)
        print("written", flush=True)
    except OSError as error:
        print(error.strerror, flush=True)
"""


@contextmanager
def somebody(group):
    """Another program of the node, in this group. Asked, it tries to write on the drive."""
    with subprocess.Popen(["/usr/bin/python3", "-c", SOMEBODY], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                          preexec_fn=lambda: enter(group)) as running:
        one_at_a_time = threading.Lock()

        def tries():
            with one_at_a_time:
                running.stdin.write(NEW + "\n")
                running.stdin.flush()
                return running.stdout.readline().strip()
        yield tries


@contextmanager
def in_this_process():
    """Runs functions of the program here, and closes the files that a process of its own would close as it ends."""
    held, hold, keep_others_out = [], NODE.hold, NODE.keep_others_out

    def keep(*given):
        held.extend(hold(*given))
        return held[-2:]

    def keep_out(*given):
        held.append(keep_others_out(*given))
        return held[-1]
    with mock.patch.multiple(NODE, hold=keep, keep_others_out=keep_out, leave_with_the_connection=mock.DEFAULT,
                             GONE=threading.Event(), OTHERS_SECONDS=0.5, enter_own_group=lambda: SESSION.stat().st_ino), (
            mock.patch.object(NODE.signal, "alarm")):
        try:
            yield held
        finally:
            for file in held:
                os.close(file)


class DiskSync(SentToTheNode):
    def setUp(self):
        super().setUp()
        shutil.rmtree(KEPT, ignore_errors=True)

    def start(self, drive=None, **settings):
        """The job on its way. `drive` is what the slow-drive library is told, and without it the drive is real."""
        ENVIRONMENT.unlink(missing_ok=True)
        if drive is not None:
            ENVIRONMENT.write_text("".join("export %s=%s\n" % (name, shlex.quote(str(value)))
                                           for name, value in {"LD_PRELOAD": SLOW_DRIVE, **drive}.items()))
        job = subprocess.Popen(["/usr/bin/python3", "-I", "-B", "-c", START, SCRIPT, json.dumps({**SHORT, **settings})],
                               env=self.env)
        self.addCleanup(job.wait)
        self.addCleanup(job.kill)
        return job

    def run_job(self, drive=None, **settings):
        """The exit status of a whole run, and the result it kept."""
        shutil.rmtree(KEPT, ignore_errors=True)
        status = self.start(drive, **settings).wait(timeout=120)
        [kept] = KEPT.iterdir()
        self.assertEqual(kept.stat().st_mode & 0o777, 0o600)
        return status, kept.read_text()

    def start_writing(self, drive=None, **settings):
        """The job on its way, once its program writes."""
        job = self.start(drive=drive or {}, SECONDS=20, LIMIT=60, **settings)
        self.assertTrue(wait_for(lambda: any(self.drive.read(PLACE + 65 * MIB, 4096))), "the test did not start")
        self.assertTrue(self.drive.holders())
        return job

    def assertGone(self):
        self.assertTrue(wait_for(lambda: not self.drive.holders()), "the program still has the drive")

    def test_a_fast_drive_passes_and_the_node_gets_only_the_one_program(self):
        status, kept = self.run_job()
        self.assertEqual(status, 0, kept)
        self.assertRegex(kept, r"(?m)^alone: 50 of 50 syncs made, half within [0-9.]+ ms, 99 of 100 within [0-9.]+ ms, "
                               r"the longest [0-9.]+ ms$")
        self.assertRegex(kept, r"(?m)^beside the load: 50 of 50 syncs made,")
        self.assertRegex(kept, r"(?m)^load: [0-9.]+ of 64 MiB a second$")
        self.assertRegex(kept, r"\nPASS  the new drive of pve-node-2 [^\n]*\n\Z")
        self.assertSentOnly("1", "64", "60", "30", "15")

    def test_a_slow_drive_stops_the_move(self):
        # The mark is flush 1, and each sync is one: 2 to 51 in the first part, 52 to 101 in the second.
        cases = {
            "always over etcd's limit": (
                {"SYNC_US": 15000}, {"SLOW": JOB.SLOW}, {"alone, 99 of 100", "beside the load, 99 of 100"}),
            # At 35 ms each, the 50 of the second part fall behind by 750 ms.
            "only beside the load": ({"SLOW": "52:101:35000"}, {"SLOW": 400000}, {"beside the load, 99 of 100"}),
            # Two of a second each take the part and the second it waits for late syncs, so the other 48 are never made.
            "too slow to make every sync": (
                {"SLOW": "52:101:1000000"}, {"STALLED": JOB.STALLED},
                {"beside the load, a sync took", "beside the load, not every sync was made"}),
            "one sync over the warning's threshold": ({"SLOW": "20:20:600000"}, {"STALLED": JOB.STALLED}, {"alone, a sync took"}),
            # One sync of 100 is slow, and the 49 that were due meanwhile waited too.
            "a stall between two samples": (
                {"SLOW": "20:20:1000000"}, {"SLOW": 500000, "SECONDS": 2}, {"alone, 99 of 100"}),
        }
        for what, (drive, limits, stops) in cases.items():
            with self.subTest(what):
                self.fit_another()
                status, kept = self.run_job(drive=drive, **limits)
                self.assertEqual(status, 1, kept)
                said = re.findall(r"(?m)^FAIL  do not move k8s-main: ((?:alone|beside the load), "
                                  r"(?:99 of 100|a sync took|not every sync was made))", kept)
                self.assertEqual((set(said), kept.count("FAIL")), (stops, len(stops)), kept)
                self.assertNotIn("PASS", kept)

    # A short hiccup when a part ends is within the limits, so the syncs behind it are late and not missing.
    def test_a_hiccup_as_a_part_ends_drops_no_sync(self):
        status, kept = self.run_job(drive={"SLOW": "49:49:400000"})
        self.assertRegex(kept, r"(?m)^alone: 50 of 50 syncs made, .*, the longest [4-9]\d\d\.\d\d ms$")
        self.assertEqual(status, 0, kept)

    # "with and without a bounded load": a write that takes long holds up others, and none of them may follow in a burst.
    # It takes 32.8 intervals of 1/64 second here, so even one that is made up for comes right before the next one.
    def test_the_load_never_comes_faster_than_its_pace(self):
        writes = nodes.FIXTURE / "writes"
        writes.unlink(missing_ok=True)
        status, kept = self.run_job(drive={"HOLD": "%d:10" % MIB, "WRITES": writes}, LEAST_LOAD=90)
        turns, began = zip(*(map(int, line.split()) for line in writes.read_text().splitlines()))
        by_clock, by_start = ([later - earlier for earlier, later in zip(times, times[1:])] for times in (turns, began))
        print("%d writes. Least time between two: %d us by the program's clock, %d us by their starts." % (
            len(began), min(by_clock), min(by_start)), flush=True)
        # An interval is 15625 microseconds. The load reads the clock twice before it writes, so a millisecond is left for
        # a computer that pauses in between. The starts are not judged: a write that the computer starts late, by any
        # time, comes closer to the next one.
        self.assertGreater(len(began), 16)
        self.assertGreater(min(by_clock), 14625)
        # Half of the load was held up and is not made up for.
        self.assertLessEqual(len(began), 33)
        self.assertEqual(status, 1, kept)
        self.assertIn("FAIL  do not move k8s-main: the drive took less than 90 percent of the load", kept)

    # A failing drive can take a part of a write and report no error.
    def test_a_write_that_is_cut_short_is_no_result(self):
        no_test = "no test measured this drive"
        for what, cut, left in (("the first zeros'", "4096:1", no_test), ("a record's", "2300:5", no_test),
                                ("the load's", "%d:10" % MIB, no_test), ("the mark's", "4096:103", no_test),
                                ("the last zeros'", "%d:102" % (80 * MIB), "the drive is not blank")):
            with self.subTest(what):
                self.fit_another()
                status, kept = self.run_job(drive={"CUT": cut})
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. the test stopped on the node: a write was "
                              "cut short", kept)
                self.assertEqual(ask("measured"), (1, {"stopped": left}))

    # The drive gets its storage only when the last test of it came to its end. A test that is killed cannot clear its bytes,
    # and nobody can tell for certain that they are its own.
    def test_every_run_keeps_to_the_one_place_and_only_a_whole_one_counts(self):
        no_test, not_blank = (1, {"stopped": "no test measured this drive"}), (1, {"stopped": "the drive is not blank"})
        self.assertEqual(ask("measured"), no_test)
        for number, (kill, left, says) in enumerate((
                (None, [PLACE], None), (None, [PLACE], None), ("pwrite:1", [], no_test), (None, [PLACE], None),
                ("fdatasync:75", None, not_blank)), 1):
            with self.subTest(number=number, kill=kill):
                status, kept = self.run_job(drive={"KILL_AT": kill} if kill else None)
                self.assertEqual(status, 1 if kill else 0, kept)
                if kill:
                    self.assertIn("nothing shows that etcd can run on pve-node-2. the test gave no readable answer", kept)
                self.assertGone()
                written, used = self.drive.written(), self.drive.used()
                self.assertTrue(PLACE <= min(written) and max(written) < PLACE_END, (min(written), max(written)))
                if left is None:
                    self.assertGreater(len(used), 1)
                else:
                    self.assertEqual(list(used), left)
                answer = ask("measured")
                self.assertEqual(answer if says else (answer[0], answer[1].get("path")), says or (0, NEW))
                self.assertEqual(self.drive.changed(used), [])
        self.refuse("what a killed test left", "the drive is not blank")

    def test_a_killed_job_or_a_cut_connection_ends_the_program_and_clears_the_drive(self):
        for what, hangs in (("python3", False), ("ssh", False), ("python3", True)):
            with self.subTest(what, hangs=hangs):
                self.fit_another()
                # Flush 2 is that of the first record, so a drive that hangs does so before the job is ended.
                job = self.start_writing({"SLOW": "2:9999:%d" % (900000000 if hangs else 1000)})
                ended = time.monotonic()
                if what == "python3":
                    job.kill()
                else:
                    subprocess.run(["pkill", "-KILL", "-P", str(job.pid), "-x", "ssh"], check=True)
                self.assertNotEqual(job.wait(timeout=20), 0)
                self.assertGone()
                # Well before the parts are over.
                self.assertLess(time.monotonic() - ended, 12)
                if not hangs:
                    self.assertEqual(self.drive.changed({}), [])

    def test_a_connection_that_goes_while_the_zeros_are_put_back_leaves_no_mark(self):
        write = NODE.write_whole

        def write_and_go(file, data, offset):
            write(file, data, offset)
            if len(data) == NODE.AREA:
                NODE.GONE.set()
        with in_this_process(), mock.patch.object(NODE, "write_whole", write_and_go), (
                self.assertRaisesRegex(NODE.Stopped, "the connection is gone")):
            NODE.measure(1, 64, 60, 30, 15)
        self.assertEqual(self.drive.used(), {})

    # A network that drops everything closes nothing, so the node's sshd still takes the job to be there.
    def test_a_job_that_falls_silent_ends_the_program(self):
        job = self.start_writing(SILENT=3)
        ssh = int(subprocess.run(["pgrep", "-P", str(job.pid), "-x", "ssh"], check=True, capture_output=True).stdout)
        # Heard every second, the program outlives the time of silence that ends it.
        time.sleep(5)
        self.assertTrue(self.drive.holders())
        silent = time.monotonic()
        os.kill(ssh, signal.SIGSTOP)
        try:
            self.assertGone()
            self.assertLess(time.monotonic() - silent, 12)
            self.assertEqual(self.drive.changed({}), [])
            self.assertIsNone(job.poll())
        finally:
            os.kill(ssh, signal.SIGCONT)
        self.assertEqual(job.wait(timeout=20), 1)

    def test_a_drive_that_never_answers_ends_the_test_at_its_limit(self):
        started = time.monotonic()
        status, kept = self.run_job(drive={"SLOW": "5:5:900000000"}, LIMIT=3)
        self.assertEqual(status, 1, kept)
        self.assertLess(time.monotonic() - started, 15)
        self.assertGone()

    def test_a_drive_too_slow_to_look_at_ends_the_test_before_it_writes(self):
        started = time.monotonic()
        # The drive takes 63 reads, two at once.
        status, kept = self.run_job(drive={"READ_US": 800000}, LOOK=3)
        self.assertEqual(status, 1, kept)
        self.assertLess(time.monotonic() - started, 15)
        self.assertGone()
        self.assertEqual(self.drive.changed({}), [])
        # A read for the storage ends the same way when the one who started it is gone.
        started = time.monotonic()
        self.assertEqual(ask("measured", "3", READ_US="800000"), (-signal.SIGALRM, {}))
        self.assertLess(time.monotonic() - started, 15)

    # "chosen in a way that cannot hit the Sabrent or any drive that holds data"
    def test_only_the_one_drive_of_that_model_is_taken(self):
        def another():
            other = Drive("/dev/nvme2n1", "eui.e8238fa6bf530001001b448b41000002")
            self.addCleanup(other.close)

        def unknown():
            (FACTS / self.drive.number() / "wwid").unlink()

        none = "the test stopped on the node: 0 drives can be the new one"
        cases = {
            "it is the Sabrent": (lambda: self.drive.identify(WWID, "Sabrent Rocket 4.0 Plus"), none),
            "it is another model of the maker": (lambda: self.drive.identify(WWID, "WD_BLACK SN850 2TB"), none),
            "it is the same model of another size": (lambda: self.drive.identify(WWID, "WD_BLACK SN850X 4000GB"), none),
            "it has no identity": (unknown, none),
            "two can be it": (another, none.replace("0", "2")),
        }
        # The one with a heatsink is that drive too.
        self.drive.identify(WWID, "WD_BLACK SN850X HS 2000GB")
        self.assertEqual(self.run_job()[0], 0)
        for what, (change, said) in cases.items():
            with self.subTest(what):
                self.fit_another()
                change()
                status, kept = self.run_job()
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. " + said, kept)
                self.assertEqual(self.drive.changed({}), [])
                self.assertEqual(ask("which"), (1, {"stopped": said.split(": ")[1]}))

    def refuse(self, what, said, drive=None, also=()):
        """The job and the look before the storage both refuse the drive, and no byte of it changes."""
        with self.subTest(what):
            before = {one: one.used() for one in (self.drive, *also)}
            self.assertTrue(before[self.drive])
            status, kept = self.run_job(drive)
            self.assertEqual(status, 1, kept)
            self.assertIn("the test stopped on the node: " + said, kept)
            if drive is None:
                self.assertEqual(ask("measured"), (1, {"stopped": said}))
            self.assertEqual([one.changed(held) for one, held in before.items()], [[] for _ in before])

    def test_a_drive_with_something_on_it_is_not_written(self):
        other = "eui.e8238fa6bf530001001b448b41000002"
        for what, place, data in (
                ("its first byte", 0, b"\1"), ("its middle", 100 * MIB + 12345, b"a file nobody has a table of"),
                ("the byte before the place", PLACE - 1, b"\1"), ("the place's first byte", PLACE, b"\1"),
                ("the place", PLACE + 40 * MIB, b"\1"), ("the byte after the place", PLACE_END, b"\1"),
                ("its last byte", SIZE - 1, b"\1"),
                ("the place, a test's of another drive", PLACE, NODE.mark(other))):
            self.fit_another()
            self.drive.write(place, data)
            self.refuse("something at " + what, "the drive is not blank")
        self.fit_another()
        self.assertEqual(self.run_job()[0], 0)
        # Where a test has its mark, its load and its records, and where it has nothing.
        for at in (PLACE + 100, PLACE + 4096, PLACE + 40 * MIB + 7, PLACE + 65 * MIB + 2300, PLACE_END - 14):
            was = self.drive.read(at, 14)
            self.drive.write(at, b"somebody's own")
            self.refuse("something in the place at %d since its test" % (at - PLACE), "the drive is not blank")
            self.drive.write(at, was)
        # Behind the mark of its own test, and then on the drive that took its place.
        self.drive.write(100 * MIB, b"\1")
        self.refuse("something since its test", "the drive is not blank")
        self.drive.write(100 * MIB, b"\0")
        self.drive.identify(other)
        self.refuse("a copy of a tested drive", "the drive is not blank")

    # A path and a number go to whichever drive Linux finds there.
    def test_another_drive_under_its_name_is_not_written(self):
        other, wwid = "eui.e8238fa6bf530001001b448b41000002", FACTS / self.drive.number() / "wwid"
        self.assertEqual(self.run_job()[0], 0)
        self.drive.identify(other)
        with self.subTest("fitted after the test of the first one"):
            for at in range(PLACE, PLACE_END, MIB):
                self.drive.write(at, bytes(MIB))
            self.assertEqual(self.drive.used(), {})
            self.assertEqual(ask("measured"), (1, {"stopped": "no test measured this drive"}))
        self.drive.write(100 * MIB, b"somebody's file")
        wwid.with_suffix(".next").write_text("eui.e8238fa6bf530001001b448b41000003\n")
        self.refuse("fitted between the choice and the opening", "the drive is another one now",
                    {"SWAP": "%s>%s" % (wwid.with_suffix(".next"), wwid)})
        self.drive.identify(WWID)
        second = Drive("/dev/nvme2n1", other, "Sabrent Rocket 4.0 Plus")
        self.addCleanup(second.close)
        second.write(100 * MIB, b"somebody's file")
        (NAMES / ("nvme-" + WWID)).unlink()
        (NAMES / ("nvme-" + WWID)).symlink_to(second.name)
        self.refuse("the lasting name leads to another drive", "the drive is another one now", also=[second])

    # "Isolate the drive so only the test or setup can write"
    def test_nobody_else_writes_on_the_drive_from_the_look_to_the_end_of_the_test(self):
        tried = []

        def and_somebody(step):
            def both(*given):
                tried.append(tries())
                done = step(*given)
                tried.append(tries())
                return done
            return both
        with somebody(ANOTHER) as tries:
            with in_this_process(), mock.patch.multiple(
                    NODE, only_zeros=and_somebody(NODE.only_zeros), write_whole=and_somebody(NODE.write_whole)), (
                    mock.patch.object(NODE.os, "fdatasync", and_somebody(os.fdatasync))):
                NODE.measure(1, 64, 60, 30, 15)
            # Before and after each of the two parts of the look and of 100 records and their flushes, beside the load.
            self.assertGreater(len(tried), 2 * (2 + 2 * 100))
            self.assertEqual(set(tried), {"Operation not permitted"})
            self.assertEqual(list(self.drive.used()), [PLACE])
            # The kernel lets others in again a moment after the last file is closed, also when the program is killed.
            self.assertTrue(wait_for(lambda: tries() == "written"))
            self.fit_another()
            job = self.start_writing()
            self.assertEqual(tries(), "Operation not permitted")
            [running] = self.drive.holders()
            os.kill(running, signal.SIGKILL)
            self.assertEqual(job.wait(timeout=20), 1)
            self.assertTrue(wait_for(lambda: tries() == "written"))

    def test_only_the_command_writes_on_the_drive_until_it_has_ended(self):
        self.assertEqual(self.run_job()[0], 0)
        made, go = (nodes.FIXTURE / name for name in ("made", "go"))
        command = ["/bin/sh", "-c", 'printf label | dd of="$0" status=none; : >"$1"; until [ -e "$2" ]; do sleep 0.01; done',
                   "{}", str(made), str(go)]
        for killed in (False, True):
            with self.subTest(killed=killed), somebody(SESSION) as tries:
                for at in (0, 100 * MIB):
                    self.drive.write(at, bytes(15))
                for file in (made, go):
                    file.unlink(missing_ok=True)
                running = program("give", ask("measured")[1]["state"], *command)
                self.assertTrue(wait_for(made.exists))
                self.assertEqual(tries(), "Operation not permitted")
                if killed:
                    running.kill()
                    running.wait()
                    # With the drive still open, no other one can get its path.
                    self.assertTrue(self.drive.holders())
                    self.assertEqual(tries(), "Operation not permitted")
                self.assertEqual(self.drive.used()[0][:6], b"label\0")
                go.touch()
                said, _ = running.communicate()
                self.assertGone()
                self.assertEqual(said, "" if killed else '{"status": 0, "said": ""}\n')
                self.assertTrue(wait_for(lambda: tries() == "written"))
        with self.subTest("without a group that has nothing but the command in it"):
            for file in (made, go):
                file.unlink()
            most = SESSION / "cgroup.max.descendants"
            self.addCleanup(most.write_text, most.read_text())
            most.write_text("0")
            self.assertEqual(ask("give", "any", *command), (1, {"stopped": "the command cannot have a group of its own"}))
            self.assertFalse(made.exists())

    # "keep both writes off if it cannot be established"
    def test_nothing_is_written_when_the_kernel_does_not_keep_others_out(self):
        def without_the_right_to_ask():
            ctypes.CDLL(None).prctl(24, 21)  # PR_CAPBSET_DROP of CAP_SYS_ADMIN, from the next program on.
        said, test = (1, {"stopped": "the kernel did not keep others out"}), ("measure", "1", "64", "60", "30", "15")
        self.assertEqual(ask(*test, first=without_the_right_to_ask), said)
        self.assertEqual(self.drive.written(), {})
        # The kernel's count of who has the drive open cannot be found, or never comes.
        with tempfile.NamedTemporaryFile() as nothing:
            nothing.write(struct.pack("<4x5I", 24, 0, 0, 0, 0))
            nothing.flush()
            for change in ({"KERNEL": nothing.name}, {"places": lambda *_: [8, 4, 0]}):
                with self.subTest(change), in_this_process(), mock.patch.multiple(NODE, **change), (
                        self.assertRaisesRegex(NODE.Stopped, "the kernel does not say who has the drive open")):
                    NODE.measure(1, 64, 60, 30, 15)
                self.assertEqual(self.drive.written(), {})
        # Nothing else kept it from writing.
        self.assertEqual(ask(*test)[0], 0)
        self.assertEqual(list(self.drive.used()), [PLACE])
        ran = nodes.FIXTURE / "ran"
        ran.unlink(missing_ok=True)
        state = ask("measured")[1]["state"]
        self.assertEqual(ask("give", state, "touch", str(ran), first=without_the_right_to_ask), said)
        self.assertFalse(ran.exists())

    # The kernel asks when a file is opened, and not at each write. A mapping and a loop device write through a file that no
    # process lists any more.
    def test_a_program_that_can_write_already_stops_the_test_and_the_command(self):
        self.assertEqual(self.run_job()[0], 0)
        state, before = ask("measured")[1]["state"], self.drive.used()

        def refused(listed):
            self.assertEqual(bool(self.drive.holders()), listed)
            for asked in (lambda: NODE.measure(1, 64, 60, 30, 15), NODE.measured, lambda: NODE.give(state, "true")):
                with in_this_process(), self.assertRaisesRegex(NODE.Stopped, "another program has the drive open"):
                    asked()
            self.assertEqual(self.drive.changed(before), [])
        # Not Python's own mmap, which keeps a file of its own open.
        for what, then in (("a file", ""), ("a mapping", "ctypes.CDLL(None).mmap(None, 4096, 3, 1, file.fileno(), 0); file.close()")):
            opens = "import ctypes, sys, time; file = open(sys.argv[1], 'r+b'); %s\nprint(flush=True); time.sleep(600)" % then
            with self.subTest(what), subprocess.Popen(["/usr/bin/python3", "-c", opens, NEW], stdout=subprocess.PIPE) as other:
                try:
                    self.assertEqual(other.stdout.readline(), b"\n")
                    refused(listed=what == "a file")
                finally:
                    other.kill()
        with self.subTest("a loop device"):
            name = "/dev/%sover" % OUR
            make_node(name, os.makedev(7, self.drive.minor))
            self.addCleanup(Path(name).unlink)
            with open(name, "r+b", buffering=0) as file:
                over = fit("/dev/over", file)
            try:
                refused(listed=False)
            finally:
                remove(over, os.environ["HOME_OPS_TEST_RUN"])
        # udev and LVM look at a drive for a moment.
        reader = open(NEW, "rb", buffering=0)
        threading.Timer(1, reader.close).start()
        self.assertEqual(ask("give", state, "true"), (0, {"status": 0, "said": ""}))

    # The read before the storage command keeps nobody out.
    def test_a_write_during_the_look_is_seen(self):
        read, reads = NODE.only_zeros, []

        def then_somebody_writes(direct, start, end):
            clean = read(direct, start, end)
            reads.append(start)
            if start:
                self.drive.write(100 * MIB, b"somebody's file")
            return clean
        self.assertEqual(self.run_job()[0], 0)
        before = self.drive.used()
        with in_this_process(), mock.patch.object(NODE, "only_zeros", then_somebody_writes), (
                self.assertRaisesRegex(NODE.Stopped, "something wrote on the drive meanwhile")):
            NODE.measured()
        self.assertEqual((len(reads), self.drive.changed(before)), (2, [100 * MIB]))

    # "prepare the one exact command", "chosen in a way that cannot hit ... any drive that holds data": Proxmox writes some
    # time after the look.
    def test_the_command_runs_only_on_the_drive_as_it_was_read(self):
        self.assertEqual(self.run_job()[0], 0)
        ran = nodes.FIXTURE / "ran"
        ran.unlink(missing_ok=True)
        command = ["/bin/sh", "-c", 'echo "$1 $2" | tee "$0"; echo why >&2; exit 3', str(ran), "{}", "an { }"]
        state = ask("measured")[1]["state"]
        self.assertEqual(ask("give", state, *command), (0, {"status": 3, "said": NEW + " an { }\nwhy"}))
        ran.unlink()
        gone = "this is not the drive that was read or something wrote on it since"
        self.drive.identify("eui.e8238fa6bf530001001b448b41000002")
        self.assertEqual(ask("give", state, *command), (1, {"stopped": gone}))
        self.drive.identify(WWID)
        held = os.open(NEW, os.O_RDWR | os.O_EXCL)
        self.assertEqual(ask("give", state, *command), (1, {"stopped": "the drive is in use"}))
        os.close(held)
        self.assertEqual(ask("give", state, "true"), (0, {"status": 0, "said": ""}))
        # Linux puts what waits in the node's memory on the drive when the last file is closed, and so not when a program that
        # writes on it closes its file while this one has the drive open.
        with open(NEW, "r+b", buffering=0) as writer:
            os.pwrite(writer.fileno(), b"somebody's file", PLACE + 40 * MIB)
            with program("give", state, *command) as running:
                self.assertTrue(wait_for(self.drive.holders))
                writer.close()
                self.assertEqual(json.loads(running.stdout.read()), {"stopped": gone})
        self.assertFalse(ran.exists())

    # The kernel counts the writes on a drive from zero again when it finds the drive anew.
    def test_the_drive_as_it_was_before_a_restart_is_not_the_one_that_was_read(self):
        def counts():
            facts = (FACTS / self.drive.number() / "stat").read_text().split()
            return facts[6], facts[13]
        self.assertEqual(self.run_job()[0], 0)
        gone = 1, {"stopped": "this is not the drive that was read or something wrote on it since"}
        self.drive.find_again()
        state, before = ask("measured")[1]["state"], counts()
        with self.subTest("the drive was pulled and put back"):
            self.drive.write(100 * MIB, b"somebody's file")
            self.drive.find_again()
            self.assertEqual(counts(), before)
            self.assertEqual(ask("give", state, "true"), gone)
            self.drive.write(100 * MIB, bytes(15))
        with self.subTest("the node restarted"):
            state = ask("measured")[1]["state"]
            with tempfile.NamedTemporaryFile("w") as boot:
                boot.write("00000000-0000-4000-8000-000000000000\n")
                boot.flush()
                subprocess.run(["mount", "--bind", boot.name, NODE.BOOT], check=True)
                try:
                    self.assertEqual(ask("give", state, "true"), gone)
                finally:
                    subprocess.run(["umount", NODE.BOOT], check=True)
            self.assertEqual(ask("give", state, "true"), (0, {"status": 0, "said": ""}))

    # Linux gives a free path and number to the next drive that it finds, and Proxmox writes on the drive that has the path.
    def test_no_other_drive_gets_the_path_until_the_command_has_ended(self):
        self.assertEqual(self.run_job()[0], 0)
        state, label = ask("measured")[1]["state"], b"LABELONE"
        with new_file() as other, in_this_process() as held:
            def create(words, **_):
                # The program closed the first of its two files before this.
                held.pop(0)
                # The drive goes as soon as nothing has it open.
                with open(words[1], "r+b", buffering=0) as last:
                    fcntl.ioctl(last, 0x4C01)
                with open(words[1], "r+b", buffering=0) as writer:
                    try:
                        attach(writer, other)
                        said = "another drive was fitted"
                    except OSError as error:
                        said = error.strerror
                    os.pwrite(writer.fileno(), label, 512)
                    os.fsync(writer)
                return subprocess.CompletedProcess(words, 0, said)
            with mock.patch.object(NODE.subprocess, "run", create):
                self.assertEqual(NODE.give(state, "create", "{}")["said"], "Device or resource busy")
            self.assertEqual([os.pread(one.fileno(), 8, 512) for one in (self.drive.bytes, other)], [label, bytes(8)])

    def test_a_drive_in_use_is_not_written(self):
        busy = "the drive is in use"
        self.assertEqual(self.run_job()[0], 0)
        held = os.open(NEW, os.O_RDWR | os.O_EXCL)
        self.refuse("another program has it", busy)
        os.close(held)
        self.drive.close()
        number, partition, file = os.environ["PARTITIONED"].split()
        self.drive = Drive(fitted=(number, file))
        make_node(NEW + "p1", os.makedev(*map(int, partition.split(":"))))
        self.addCleanup(Path(NEW + "p1").unlink)
        with self.mounted(NEW + "p1"):
            self.refuse("a partition of it is mounted", busy)
        # A partition is another way to the drive's bytes. The kernel keeps it when the table on the drive is gone.
        said = "the drive has a partition"
        self.refuse("it has a partition that nothing uses", said)
        for at in self.drive.used():
            self.drive.write(at, bytes(4096))
        with self.subTest("it is blank and still has a partition"):
            self.assertEqual(self.drive.used(), {})
            self.assertIn("the test stopped on the node: " + said, self.run_job()[1])
            for asked in (("measured",), ("give", "any", "true")):
                self.assertEqual(ask(*asked), (1, {"stopped": said}))
            self.assertEqual(self.drive.used(), {})
        self.fit_another()
        subprocess.run(["mkfs.ext4", "-q", NEW], check=True)
        with self.mounted(NEW):
            self.refuse("a file system on it is mounted", busy)

    @contextmanager
    def mounted(self, device):
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run(["mount", "-o", "ro", device, folder], check=True)
            try:
                yield
            finally:
                subprocess.run(["umount", folder], check=True)

    def test_a_result_that_cannot_be_kept_stops_the_job_before_it_reaches_the_node(self):
        KEPT.parent.mkdir(parents=True, exist_ok=True)
        KEPT.write_text("")
        self.addCleanup(KEPT.unlink)
        self.assertNotEqual(self.start().wait(timeout=60), 0)
        self.assertEqual(self.sent(), [])


class ThisComputer(unittest.TestCase):
    """The tests leave the computer they run on as it was."""

    # The container may make device nodes, so only its rules keep it from this computer's own drives. No drive has the number
    # that is asked for here: with a rule that allows too much, Linux finds none, and still no real drive is opened.
    def test_a_drive_that_is_not_for_the_tests_cannot_be_opened(self):
        make_node("/dev/own", os.makedev(259, 2 ** 20 - 1))
        self.addCleanup(Path("/dev/own").unlink)
        with self.assertRaises(PermissionError):
            os.close(os.open("/dev/own", os.O_RDONLY))

    # "removes what a killed one leaves" and "stop or remove only the processes, containers, networks and folders your own run
    # started, by the id it recorded" (AGENTS.md)
    def test_only_what_an_ended_run_left_is_removed(self):
        def there(minor):
            return Path("/sys/block/loop%d" % minor).exists()

        over = "0a1b2c3d.4321.98765.1790000000"
        used = Drive()
        self.addCleanup(used.close)
        for idle in LOOPS:
            with suppress(FileExistsError):
                control(0x4C80, idle)
                break
        self.addCleanup(lambda: there(idle) and control(0x4C81, idle))
        with tempfile.NamedTemporaryFile(prefix=OWN % over, dir=STORE) as file:
            file.truncate(MIB)
            stale = fit("/dev/stale", file)
        remove_left([])
        self.assertTrue(there(stale))
        remove_left([over])
        self.assertEqual([there(minor) for minor in (stale, used.minor, idle)], [False, True, True])

    def test_a_loop_device_that_cannot_be_removed_is_an_error(self):
        refused = OSError(errno.EPERM, "")
        with mock.patch.object(sys.modules[__name__], "control", side_effect=refused), self.assertRaises(PermissionError):
            remove(FIRST, "nobody")


class Verdict(unittest.TestCase):
    """Rule: the job passes only when the node's whole answer was read, and in both parts every due sync was made, at
    least 99 of every 100 ended in under 10 ms, none took 500 ms, and nine tenths of the load was written."""

    DUE = 100

    def setUp(self):
        seconds = JOB.SECONDS
        self.addCleanup(setattr, JOB, "SECONDS", seconds)
        JOB.SECONDS = self.DUE // NODE.SYNCS_PER_SECOND
        self.load = JOB.SECONDS * JOB.LOAD_MIB_PER_SECOND * MIB
        self.fast = [9999] * self.DUE

    def answer(self, **parts):
        return {"alone": self.fast, "loaded": self.fast, "load_bytes": self.load, **parts}

    def test_every_split_of_a_parts_syncs_is_judged_by_both_limits(self):
        for slow in range(self.DUE + 1):
            for stalled in range(self.DUE + 1 - slow):
                for missing in range(self.DUE + 1 - slow - stalled):
                    fast = self.DUE - slow - stalled - missing
                    # At each limit and just below it: 10 ms is slow and 500 ms a stall.
                    times = [500000] * stalled + [10000, 499999][:slow] + [10000] * (slow - 2) + [9999] * fast
                    passes = slow <= 1 and stalled == 0 and missing == 0
                    for part in ("alone", "loaded"):
                        _, stops = JOB.judge(self.answer(**{part: times}))
                        if (not stops) != passes:
                            self.fail("%s with %d slow, %d stalled, %d missing: %s" % (part, slow, stalled, missing, stops))

    # The runbook tells a drive that is too slow from a test that is not complete by these lines.
    def test_only_a_measured_time_is_called_too_slow(self):
        for change, stops in ({"alone": self.fast[:50]}, ["alone, not every sync was made: 50 of 100"]), (
                {"alone": []}, ["alone, not every sync was made: 0 of 100"]), (
                {"loaded": []}, ["beside the load, not every sync was made: 0 of 100"]), (
                {"load_bytes": 0}, ["the drive took less than 90 percent of the load"]), (
                {"alone": [10000] * 99}, ["alone, not every sync was made: 99 of 100",
                                          "alone, 99 of 100 syncs must end in under 10.00 ms, etcd's own guidance"]):
            with self.subTest(stops=stops):
                self.assertEqual(JOB.judge(self.answer(**change))[1], stops)

    # At the length the job really has, one of 100 syncs is 30, and still none may be missing.
    def test_a_whole_minute_is_judged_by_the_same_limits(self):
        JOB.SECONDS = 60
        whole = {"alone": [9999] * 3000, "loaded": [9999] * 3000, "load_bytes": 3840 * MIB}
        for times, passes in (([9999] * 3000, True), ([9999] * 2970 + [10000] * 30, True),
                              ([9999] * 2969 + [10000] * 31, False), ([9999] * 2999, False)):
            for part in ("alone", "loaded"):
                with self.subTest(part, made=len(times), slow=times.count(10000)):
                    self.assertEqual(not JOB.judge({**whole, part: times})[1], passes)

    # Two seconds of 64 MiB, and nine tenths of that is 115.2 MiB.
    def test_the_load_has_to_be_written(self):
        for written, passes in ((128, True), (116, True), (115, False), (0, False)):
            with self.subTest(written=written):
                self.assertEqual(not JOB.judge(self.answer(load_bytes=written * MIB))[1], passes)

    def test_an_answer_that_is_not_whole_is_never_judged(self):
        whole = json.dumps(self.answer())
        self.assertEqual(JOB.read_answer(0, whole.encode() + b"\n"), self.answer())
        without = lambda name: {key: value for key, value in self.answer().items() if key != name}
        changed = [without("alone"), without("loaded"), without("load_bytes"), self.answer(more=1), [], None, 1, "PASS",
                   *(self.answer(alone=bad) for bad in (None, {}, "", 9999, self.fast + [9999], [None], [True], ["9999"],
                                                        [99.5], [0], [-1], [[9999]], [float("nan")])),
                   *(self.answer(load_bytes=bad) for bad in (None, True, "1", 1.5, [self.load], -MIB, self.load + MIB, self.load - 1))]
        cases = [(0, json.dumps(value).encode()) for value in changed]
        cases += [(0, whole[:end].encode()) for end in range(len(whole))]
        cases += [(0, whole.encode() * 2), (0, b"\xff" + whole.encode()), (1, whole.encode()), (255, whole.encode()), (-9, b"")]
        for status, printed in cases:
            with self.assertRaises(JOB.Unproven, msg=(status, printed[:80])):
                JOB.read_answer(status, printed)

    # "judged against etcd's own guidance and the EtcdSlowFsync warning's 500 ms threshold"
    def test_a_stall_is_what_the_warning_says_it_is(self):
        rules = Path("/source/deployments/base/alerting/vmrules.yaml").read_text()
        [threshold] = re.findall(r"- alert: EtcdSlowFsync\n(?:(?!- alert:).)*?\) > ([0-9.]+)\n", rules, re.DOTALL)
        self.assertEqual(JOB.STALLED, float(threshold) * 1000000)

    # The launcher ends a job at its entry's limit, so a shorter one there would cut every slow drive's result.
    def test_the_entrys_limit_leaves_the_test_its_time(self):
        entry = json.loads(Path("/source/scripts/bin/home-ops-jobs.json").read_text())["pve-node-2:disk-sync"]
        self.assertGreater(entry["timeoutSeconds"], JOB.LOOK + JOB.LIMIT + JOB.MARGIN + 60)


class OnlyTheNewDrive(unittest.TestCase):
    """Rules: whatever happens to the drives of a node, a test writes on the one WD_BLACK SN850X of 2 TB alone, and never
    over a byte that somebody else wrote. The drive gets its storage only when the last test of that very drive came to its
    end, and nothing else was ever written on it."""

    def test_every_node_with_up_to_three_drives(self):
        models = (MODEL, "WD_BLACK SN850X HS 2000GB", "WD_BLACK SN850X 4000GB", "Sabrent Rocket 4.0 Plus", None)
        counted = 0
        for fitted in itertools.chain.from_iterable(itertools.product(models, repeat=count) for count in range(4)):
            with tempfile.TemporaryDirectory() as folder, mock.patch.object(NODE, "FACTS", folder + "/"):
                for number, model in enumerate(fitted):
                    facts = Path(folder, "259:%d" % number)
                    (facts / "device").mkdir(parents=True)
                    if model:
                        (facts / "device/model").write_text(model + "\n")
                        (facts / "wwid").write_text("eui.%d\n" % number)
                right = ["eui.%d" % number for number, model in enumerate(fitted) if model in models[:2]]
                try:
                    chosen = [NODE.new_drive()]
                except NODE.Stopped:
                    chosen = []
                counted += 1
                if chosen != (right if len(right) == 1 else []):
                    self.fail("%s was chosen from %s" % (chosen, fitted))
        self.assertEqual(counted, 1 + 5 + 5 ** 2 + 5 ** 3)

    # The real look on real files of eight bytes, with a place from the third one on and a mark of one byte, read in steps of
    # each size. A 1 is somebody's byte, and a 2 the mark.
    def test_every_way_to_use_a_drive_of_eight_bytes(self):
        for step in (1, 3, 4, 8):
            with tempfile.TemporaryFile() as drive, mock.patch.multiple(
                    NODE, PLACE=2, MARK_BYTES=1, LOOK_BYTES=step, LOOK_STRETCH=2 * step, writes=lambda _: "",
                    mark=lambda _: b"\2"):
                for used in itertools.product(range(3), repeat=8):
                    os.pwrite(drive.fileno(), bytes(used), 0)
                    right = {0: False, 2: True}.get(used[2]) if not any(used[:2] + used[3:]) else None
                    try:
                        found, _ = NODE.look(drive.fileno(), "eui.1")
                    except NODE.Stopped:
                        found = None
                    if found is not right:
                        self.fail("%s for %s read by %d" % (found, used, step))

    # The real test from its choice to its last write, on files that all have one path and one number, by a clock that
    # runs as fast as it is read. The rules are judged by the bytes alone: `whole` is what a whole test left on each drive,
    # and any other byte is somebody's. What others do while a test or the command runs is for the tests on a real drive.
    def test_every_order_of_four_events(self):
        block = 4096
        place, area, size = 2 * block, 6 * block, 10 * block

        class Killed(Exception):
            pass

        class Clock:
            now = 0
            sleep = staticmethod(lambda seconds: None)

            def perf_counter(self):
                self.now += 0.01
                return self.now

        def write(file, data, offset):
            # Nothing that a killed test would still do is done.
            if killed and len(wrote) >= stop:
                raise Killed
            real_write(file, data, offset)
            wrote.append(offset)
            if len(wrote) == stop:
                raise Killed if killed else NODE.Stopped

        real_write = NODE.write_whole
        events = ("test", "test killed at 1", "test killed at 3", "test stopped at 3", "other drive fitted",
                  "drive copied to the other", "somebody writes in the place", "somebody writes elsewhere")
        counted, ran, refused, given_storage = 0, 0, 0, 0
        with tempfile.TemporaryDirectory(dir=STORE) as folder, mock.patch.multiple(
                NODE, FACTS=folder + "/facts/", NAMES=folder + "/nvme-", PLACE=place, AREA=area, MIB=block,
                LOAD_AREA=2 * block, LOOK_BYTES=2 * block, LOOK_STRETCH=4 * block, RECORD_BYTES=23, SYNCS_PER_SECOND=5,
                write_whole=write, only_open_here=lambda direct: None,
                keep_others_out=lambda *_: os.open("/dev/null", os.O_RDONLY)), (
                mock.patch.object(NODE.os, "fdatasync", lambda file: wrote.append("flushed"))), (
                mock.patch.object(NODE.stat, "S_ISBLK", lambda mode: True)):
            facts = Path(folder, "facts/0:0")
            (facts / "device").mkdir(parents=True)
            (facts / "device/model").write_text(MODEL + "\n")
            (facts / "stat").write_text("0 " * 17)
            (facts / "diskseq").write_text("7\n")
            drives = [Path(folder, "nvme-eui.%d" % number) for number in (0, 1)]
            # What each order leaves: the bytes of both drives, whether the last test of each came to its end, and which one
            # is fitted. An order one event longer goes on from there.
            after, whole = {(): ([bytes(size)] * 2, [False, False], 0)}, {}
            for order in itertools.chain.from_iterable(itertools.product(events, repeat=count) for count in range(1, 5)):
                held, ended, fitted = after[order[:-1]]
                ended, event = list(ended), order[-1]
                for drive, was in zip(drives, held):
                    drive.write_bytes(was)
                if event == "other drive fitted":
                    fitted = 1 - fitted
                (facts / "wwid").write_text("eui.%d\n" % fitted)
                drive = drives[fitted]
                if event.startswith("drive copied"):
                    shutil.copyfile(drive, drives[1 - fitted])
                elif event.startswith("somebody"):
                    with open(drive, "r+b") as file:
                        file.seek(place + block + 5 if event.endswith("place") else size - 15)
                        file.write(b"somebody's file")
                elif event.startswith("test"):
                    wrote, killed = [], "killed" in event
                    stop = int(event.split()[-1]) if " at " in event else None
                    blank = held[fitted] in (bytes(size), whole.get(fitted))
                    with in_this_process(), mock.patch.object(NODE, "time", Clock()):
                        try:
                            NODE.measure(1, 1, 1, 1, 1)
                            came = "to its end"
                        except Killed:
                            came = "to a stop"
                        except NODE.Stopped:
                            came = "to a stop" if wrote else None
                    self.assertEqual(came is not None, blank, order)
                    if came:
                        ran += 1
                        ended[fitted] = came == "to its end"
                        self.assertEqual(ended[fitted], stop is None, order)
                        # The old mark is off the drive before any other byte is on its way.
                        self.assertEqual(wrote[:2], [place, "flushed"][:stop])
                        now = drive.read_bytes()
                        if ended[fitted]:
                            self.assertEqual(whole.setdefault(fitted, now), now)
                            self.assertEqual(now.strip(b"\0"), now[place:place + block].strip(b"\0"))
                        elif not killed:
                            self.assertEqual(now, bytes(size), order)
                    else:
                        refused += 1
                        self.assertTrue(drive.read_bytes() == held[fitted] and not wrote, order)
                found, commands = drive.read_bytes(), []

                def make(command, **_):
                    gives.pop(0)  # The program closed the first of its two files before this.
                    commands.append(command)
                    return mock.Mock(returncode=0)
                with suppress(NODE.Stopped), mock.patch.object(NODE.subprocess, "run", make):
                    with in_this_process():
                        state = NODE.measured()["state"]
                    with in_this_process() as gives:
                        NODE.give(state, "make the storage", "{}")
                given = commands == [["make the storage", str(drive)]]
                self.assertEqual(len(commands), given)
                given_storage += given
                if given != (ended[fitted] and found == whole[fitted]):
                    self.fail("the storage is %s after %s" % ("given" if given else "refused", order))
                if len(order) < 4:
                    after[order] = ([one.read_bytes() for one in drives], ended, fitted)
                counted += 1
        self.assertEqual(counted, sum(len(events) ** count for count in range(1, 5)))
        print("%d orders of events: %d tests ran and %d were refused, and the storage command ran %d times" % (
            counted, ran, refused, given_storage), flush=True)

    def test_a_test_too_long_for_its_place_is_refused(self):
        with mock.patch.object(NODE.signal, "alarm"), mock.patch.object(
                NODE, "leave_with_the_connection"), mock.patch.object(NODE, "new_drive") as chosen:
            chosen.side_effect = NODE.Stopped("it would have started")
            for seconds, said in ((JOB.SECONDS, "it would have started"), (120, "the test is too long for its place")):
                with self.subTest(seconds), self.assertRaisesRegex(NODE.Stopped, said):
                    NODE.measure(seconds, 64, 1, 1, 1)


if __name__ == "__main__":
    if sys.argv[1:] == ["fit-partitioned"]:
        fit_partitioned()
    else:
        unittest.main()
