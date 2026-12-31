"""Runs inside home-ops-disk-sync.test.sh's container.

HOO-1558's goal: the job "can target only a separately installed VM storage drive on pve, chosen in a way that cannot hit
the Sabrent or any drive that holds data", with "the limits HOO-1123 agreed, alone and under load". HOO-1163's goal: "an
unreadable or missing result fails". The node's sshd is the stand-in of home-ops-pve-read-container.py. The program on the
node is the real one, on a loop device of the kernel's, whose identity a stand-in sysfs tells; a preloaded library stands
for a slow or failing drive, and kills the program or puts another drive in its place at a chosen step."""
from contextlib import contextmanager, suppress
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
import tempfile
import time
import unittest
from unittest import mock

nodes = SourceFileLoader("nodes", str(Path(__file__).with_name("home-ops-pve-read-container.py"))).load_module()
SCRIPT = "/source/scripts/bin/home-ops-disk-sync.py"
JOB = SourceFileLoader("disk_sync", SCRIPT).load_module()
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
    NAMES.mkdir(parents=True, exist_ok=True)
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


class Drive:
    """A block device of the kernel's, blank, fitted in the stand-in node. The kernel frees it when nothing has it open any
    more. A partitioned one has a file system in its one partition."""

    def __init__(self, name=NEW, wwid=WWID, model=MODEL, partitioned=False):
        self.name = name
        self.bytes = tempfile.TemporaryFile(dir=STORE)
        self.bytes.truncate(SIZE)
        if partitioned:
            # One Linux partition of 32 MiB behind the first MiB.
            os.pwrite(self.bytes.fileno(), struct.pack("<446x4xB3xII48x2s", 0x83, 2048, 65536, b"\x55\xaa"), 0)
            subprocess.run(["mkfs.ext4", "-q", "-F", "-E", "offset=%d" % MIB, "/proc/%d/fd/%d" % (
                os.getpid(), self.bytes.fileno()), "32M"], check=True)
        control = os.open("/dev/loop-control", os.O_RDWR)
        while True:
            self.minor = fcntl.ioctl(control, 0x4C82)  # LOOP_CTL_GET_FREE
            self.make_node(name, os.makedev(7, self.minor))
            self.opened = os.open(name, os.O_RDWR)
            # LOOP_CONFIGURE with a struct loop_config: LO_FLAGS_AUTOCLEAR, and LO_FLAGS_PARTSCAN.
            info = struct.pack("<52xI176x", 12 if partitioned else 4)
            try:
                fcntl.ioctl(self.opened, 0x4C0A, struct.pack("<II", self.bytes.fileno(), 512) + info + bytes(64))
                break
            except OSError as error:
                os.close(self.opened)
                # Another container can have taken it since.
                if error.errno != errno.EBUSY:
                    raise
        os.close(control)
        self.wwid = None
        self.identify(wwid, model)

    def identify(self, wwid, model=MODEL):
        """Makes it another drive with the same path and number, as when one is taken out and another one fitted."""
        if self.wwid:
            (NAMES / ("nvme-" + self.wwid)).unlink()
        self.wwid = wwid
        say(self.number(), wwid, model)
        (NAMES / ("nvme-" + wwid)).symlink_to(self.name)

    @staticmethod
    def make_node(name, number):
        Path(name).unlink(missing_ok=True)
        os.mknod(name, 0o600 | stat.S_IFBLK, number)

    def close(self):
        os.close(self.opened)
        self.bytes.close()
        Path(self.name).unlink()
        (NAMES / ("nvme-" + self.wwid)).unlink()
        shutil.rmtree(FACTS / self.number())

    def number(self):
        return "7:%d" % self.minor

    def write(self, at, data=b"\1"):
        os.pwrite(self.opened, data, at)

    def used(self):
        """Each block of 4 KiB that holds something, by its place."""
        os.fsync(self.opened)
        found, end = {}, 0
        with suppress(OSError):  # No data after this place.
            while True:
                start = os.lseek(self.bytes.fileno(), end, os.SEEK_DATA)
                end = os.lseek(self.bytes.fileno(), start, os.SEEK_HOLE)
                for at in range(start - start % 4096, end, 4096):
                    block = os.pread(self.bytes.fileno(), 4096, at)
                    if any(block):
                        found[at] = block
        return found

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


def ask(what):
    """What the program answers to the play that gives the drive its storage."""
    done = subprocess.run(["/usr/bin/python3", "-I", str(JOB.PROGRAM), what], capture_output=True, text=True)
    return done.returncode, json.loads(done.stdout)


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

    def start_writing(self, **settings):
        """The job on its way, once its program writes."""
        job = self.start(drive={}, SECONDS=20, LIMIT=60, **settings)
        self.assertTrue(wait_for(lambda: any(os.pread(self.drive.opened, 4096, PLACE + 65 * MIB))), "the test did not start")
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
        for what, cut in (("the mark's", "4096:1"), ("a record's", "2300:5"), ("the load's", "%d:10" % MIB),
                          ("the last mark's", "4096:102")):
            with self.subTest(what):
                self.fit_another()
                status, kept = self.run_job(drive={"CUT": cut})
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. the test stopped on the node: a write was "
                              "cut short", kept)

    # What a run wrote stays, so the next one has to know it for its own, also after one that was killed. The drive gets its
    # storage only when the last test of it came to its end.
    def test_every_run_keeps_to_the_one_place_and_only_a_whole_one_counts(self):
        self.assertEqual(ask("measured"), (1, {"stopped": "no test measured this drive"}))
        for number, kill in enumerate(("pwrite:1", "fdatasync:75", None, "fdatasync:20", None), 1):
            with self.subTest(number=number, kill=kill):
                status, kept = self.run_job(drive={"KILL_AT": kill} if kill else None)
                self.assertEqual(status, 1 if kill else 0, kept)
                if kill:
                    self.assertIn("nothing shows that etcd can run on pve-node-2. the test gave no readable answer", kept)
                self.assertGone()
                used = self.drive.used()
                self.assertTrue(used)
                self.assertTrue(PLACE <= min(used) and max(used) < PLACE_END, (min(used), max(used)))
                self.assertEqual(ask("measured"), (1, {"stopped": "no test measured this drive"}) if kill else (
                    0, {"name": str(NAMES / ("nvme-" + WWID)), "path": NEW}))
                self.assertEqual(self.drive.changed(used), [])

    def test_a_killed_job_or_a_cut_connection_ends_the_program(self):
        for what in ("python3", "ssh"):
            with self.subTest(what):
                self.fit_another()
                job = self.start_writing()
                ended = time.monotonic()
                if what == "python3":
                    job.kill()
                else:
                    subprocess.run(["pkill", "-KILL", "-P", str(job.pid), "-x", "ssh"], check=True)
                self.assertNotEqual(job.wait(timeout=20), 0)
                self.assertGone()
                # Well before the parts are over.
                self.assertLess(time.monotonic() - ended, 10)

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
            self.assertLess(time.monotonic() - silent, 10)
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
                ("the place, a test's of another drive", PLACE, JOB.ON_NODE.mark(other, "measured to its end"))):
            self.fit_another()
            self.drive.write(place, data)
            self.refuse("something at " + what, "the drive is not blank")
        self.fit_another()
        self.assertEqual(self.run_job()[0], 0)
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

    def test_a_drive_in_use_is_not_written(self):
        busy = "the drive is in use"
        self.assertEqual(self.run_job()[0], 0)
        held = os.open(NEW, os.O_RDWR | os.O_EXCL)
        self.refuse("another program has it", busy)
        os.close(held)
        self.drive.close()
        self.drive = Drive(partitioned=True)
        self.refuse("it has a partition that nothing uses", "the drive is not blank")
        partition = Path("/sys/block/loop%d/loop%dp1/dev" % (self.drive.minor, self.drive.minor)).read_text()
        self.drive.make_node(NEW + "p1", os.makedev(*map(int, partition.split(":"))))
        self.addCleanup(Path(NEW + "p1").unlink)
        with self.mounted(NEW + "p1"):
            self.refuse("a partition of it is mounted", busy)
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


class Verdict(unittest.TestCase):
    """Rule: the job passes only when the node's whole answer was read, and in both parts every due sync was made, at
    least 99 of every 100 ended in under 10 ms, none took 500 ms, and nine tenths of the load was written."""

    DUE = 100

    def setUp(self):
        seconds = JOB.SECONDS
        self.addCleanup(setattr, JOB, "SECONDS", seconds)
        JOB.SECONDS = self.DUE // JOB.ON_NODE.SYNCS_PER_SECOND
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

    NODE = JOB.ON_NODE

    def test_every_node_with_up_to_three_drives(self):
        models = (MODEL, "WD_BLACK SN850X HS 2000GB", "WD_BLACK SN850X 4000GB", "Sabrent Rocket 4.0 Plus", None)
        counted = 0
        for fitted in itertools.chain.from_iterable(itertools.product(models, repeat=count) for count in range(4)):
            with tempfile.TemporaryDirectory() as folder, mock.patch.object(self.NODE, "FACTS", folder + "/"):
                for number, model in enumerate(fitted):
                    facts = Path(folder, "259:%d" % number)
                    (facts / "device").mkdir(parents=True)
                    if model:
                        (facts / "device/model").write_text(model + "\n")
                        (facts / "wwid").write_text("eui.%d\n" % number)
                right = ["eui.%d" % number for number, model in enumerate(fitted) if model in models[:2]]
                try:
                    chosen = [self.NODE.new_drive()]
                except self.NODE.Stopped:
                    chosen = []
                counted += 1
                if chosen != (right if len(right) == 1 else []):
                    self.fail("%s was chosen from %s" % (chosen, fitted))
        self.assertEqual(counted, 1 + 5 + 5 ** 2 + 5 ** 3)

    # The real look on real files of ten bytes, with a mark of one byte and a place of four, read in steps of each size.
    def test_every_way_to_use_a_drive_of_ten_blocks(self):
        marks = {self.NODE.STARTED: b"\2", self.NODE.MEASURED: b"\3"}
        for step in (1, 3, 4, 10):
            with tempfile.TemporaryFile() as drive, mock.patch.multiple(
                    self.NODE, PLACE=3, AREA=4, MARK_BYTES=1, LOOK_BYTES=step, LOOK_STRETCH=2 * step, mark=lambda _, state: marks[state]):
                for used in itertools.product(b"\0\1", b"\0\1", b"\0\1", b"\0\1\2\3", *[b"\0\1"] * 6):
                    os.pwrite(drive.fileno(), bytes(used), 0)
                    others = any(used[:3] + used[7:]) or (used[3] < 2 and any(used[3:7]))
                    right = "not blank" if others else {2: self.NODE.STARTED, 3: self.NODE.MEASURED}.get(used[3])
                    try:
                        found = self.NODE.look(drive.fileno(), "eui.1")
                    except self.NODE.Stopped:
                        found = "not blank"
                    if found != right:
                        self.fail("%s for %s read by %d" % (found, used, step))

    # The real test from its choice to its last write, on files that all have one path and one number, by a clock that
    # runs as fast as it is read. What it may do is worked out from the events alone.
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
            real_write(file, data, offset)
            wrote.append(offset)
            if len(wrote) == kill:
                raise Killed

        def hold(wwid, access):
            held.extend(real_hold(wwid, access))
            return held[-2:]

        real_write, real_hold, held = self.NODE.write_whole, self.NODE.hold, []
        events = ("test", "test killed at its mark", "test killed at its writes", "other drive fitted",
                  "drive copied to the other", "somebody writes in the place", "somebody writes elsewhere")
        counted = tested = 0
        with tempfile.TemporaryDirectory(dir=STORE) as folder, mock.patch.multiple(
                self.NODE, FACTS=folder + "/facts/", NAMES=folder + "/nvme-", PLACE=place, AREA=area, MIB=block,
                LOAD_AREA=2 * block, LOOK_BYTES=2 * block, LOOK_STRETCH=4 * block, RECORD_BYTES=23, SYNCS_PER_SECOND=5,
                leave_with_the_connection=lambda silent: None, write_whole=write, hold=hold), mock.patch.multiple(
                self.NODE.os, fdatasync=lambda file: wrote.append("flushed")), mock.patch.object(
                self.NODE.stat, "S_ISBLK", lambda mode: True), mock.patch.object(self.NODE.signal, "alarm"):
            facts = Path(folder, "facts/0:0")
            (facts / "device").mkdir(parents=True)
            (facts / "device/model").write_text(MODEL + "\n")
            for order in itertools.chain.from_iterable(itertools.product(events, repeat=count) for count in range(5)):
                # What each of the two drives holds: what somebody wrote and where, and the last test, of which drive it was
                # and how far it came.
                holds = [({}, None), ({}, None)]
                drives = [folder + "/nvme-eui.%d" % number for number in (0, 1)]
                for path in drives:
                    with open(path, "wb") as drive:
                        drive.truncate(size)
                fitted = 0
                for number, event in enumerate(order):
                    if event == "other drive fitted":
                        fitted = 1 - fitted
                    (facts / "wwid").write_text("eui.%d\n" % fitted)
                    path = drives[fitted]
                    others, last = holds[fitted]
                    if event.startswith("drive copied"):
                        shutil.copyfile(path, drives[1 - fitted])
                        holds[1 - fitted] = (dict(others), last)
                    elif event.startswith("somebody"):
                        at = place + block if event.endswith("place") else size - 1
                        with open(path, "r+b") as drive:
                            drive.seek(at)
                            drive.write(b"\xff")
                        # In the place of a test, nothing tells its bytes from the test's own.
                        if not (event.endswith("place") and last):
                            others[at] = 0xFF
                    elif event.startswith("test"):
                        wrote, kill = [], {"mark": 1, "writes": 4}.get(event.split()[-1])
                        tested += 1
                        with mock.patch.object(self.NODE, "time", Clock()):
                            try:
                                self.NODE.measure(1, 1, 1, 1, 1)
                                ended = self.NODE.MEASURED
                            except Killed:
                                ended = self.NODE.STARTED
                            except self.NODE.Stopped:
                                ended = None
                        used = bool(others) or last is not None and last[0] != fitted
                        self.assertEqual(ended is None, used, (order[:number + 1], ended))
                        if ended:
                            last = (fitted, ended)
                            holds[fitted] = (others, last)
                            # The mark is on the drive before any other byte is on its way.
                            self.assertEqual(wrote[:1 if kill == 1 else 2], [place, "flushed"][:1 if kill == 1 else 2])
                        else:
                            self.assertEqual(wrote, [])
                    with open(path, "rb") as drive:
                        found = drive.read()
                    self.assertEqual([found[at] for at in others], [0xFF] * len(others), order)
                    self.assertFalse(any(found[:place]) or any(found[place + area:-1]), order)
                    try:
                        given = self.NODE.measured()["path"] == path
                    except self.NODE.Stopped:
                        given = False
                    if given != (last == (fitted, self.NODE.MEASURED) and not others):
                        self.fail("the storage is %s after %s" % ("given" if given else "refused", order[:number + 1]))
                    # Each run is a process of its own on the node.
                    while held:
                        os.close(held.pop())
                counted += 1
        self.assertEqual(counted, sum(len(events) ** count for count in range(5)))
        print("%d orders of events, %d tests" % (counted, tested), flush=True)

    def test_a_test_too_long_for_its_place_is_refused(self):
        with mock.patch.object(self.NODE.signal, "alarm"), mock.patch.object(
                self.NODE, "leave_with_the_connection"), mock.patch.object(self.NODE, "new_drive") as chosen:
            chosen.side_effect = self.NODE.Stopped("it would have started")
            for seconds, said in ((JOB.SECONDS, "it would have started"), (120, "the test is too long for its place")):
                with self.subTest(seconds), self.assertRaisesRegex(self.NODE.Stopped, said):
                    self.NODE.measure(seconds, 64, 1, 1, 1)


if __name__ == "__main__":
    unittest.main()
