"""Runs inside home-ops-disk-sync.test.sh's container.

HOO-1558's goal: the job "can target only a separately installed VM storage drive on pve, chosen in a way that cannot hit
the Sabrent or any drive that holds data", with "the limits HOO-1123 agreed, alone and under load". HOO-1163's goal: "an
unreadable or missing result fails". The nodes are the stand-ins of home-ops-pve-read-container.py. The program on the
node is the real one, on a loop device of the kernel's; a preloaded library stands for a slow or failing drive and kills
the program at a chosen step."""
from contextlib import suppress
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
MIB, GIB = 1024 ** 2, 1024 ** 3
# What the stand-in node calls the new drive, and how that drive names its model.
NEW, MODEL = "/dev/nvme1n1", "WD_BLACK SN850X 2000GB"
# The files that hold the bytes of the loop devices.
STORE = Path("/var/lib/drive")
# Where the program keeps its writes: within this much, from the first GiB on.
PLACE = 79 * MIB
# Every read the job may send, and all to pve-node-2: which drives there are, and what the empty one is.
READS_SENT = [
    ["lsblk", "-J", "--tree", "-o", "PATH,TYPE,MAJ:MIN"],
    ["smartctl", "-j", "-i", "-H", "-A", NEW],
]

# Starts the job with some of its settings changed: a short part, and limits a busy computer cannot reach by itself.
START = """
import json, sys
from importlib.machinery import SourceFileLoader
job = SourceFileLoader("job", sys.argv[1]).load_module()
for name, value in json.loads(sys.argv[2]).items():
    setattr(job, name, value)
sys.exit(job.main())
"""
SHORT = {"SECONDS": 1, "LIMIT": 30, "SLOW": 5000000, "STALLED": 10000000, "LEAST_LOAD": 10}

# SYNC_US is how long each fdatasync takes, and SLOW="from:to:us" how long those from one count to another take.
# KILL_AT="function:count" kills the process as soon as that call of the function has been made. The writes of 1 MiB are
# counted apart from the smaller ones: HOLD="size:count" makes one take 512 ms, and CUT="size:count" writes only half of
# one when it has that size. WRITES names a file that gets two microseconds for each write of 1 MiB: when its thread last
# read the clock, and when it began.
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


class Drive:
    """A block device of the kernel's under the name NEW: blank, and 3 GiB as its maker counts them. The kernel frees it
    when nothing has it open any more."""

    def __init__(self, name=NEW):
        self.name = name
        self.bytes = tempfile.TemporaryFile(dir=STORE)
        self.bytes.truncate(3 * GIB)
        control = os.open("/dev/loop-control", os.O_RDWR)
        while True:
            self.minor = fcntl.ioctl(control, 0x4C82)  # LOOP_CTL_GET_FREE
            self.make_node(name, os.makedev(7, self.minor))
            self.opened = os.open(name, os.O_RDWR)
            # LOOP_CONFIGURE with a struct loop_config: LO_FLAGS_AUTOCLEAR.
            info = struct.pack("<52xI176x", 4)
            try:
                fcntl.ioctl(self.opened, 0x4C0A, struct.pack("<II", self.bytes.fileno(), 512) + info + bytes(64))
                break
            except OSError as error:
                os.close(self.opened)
                # Another container can have taken it since.
                if error.errno != errno.EBUSY:
                    raise
        os.close(control)

    @staticmethod
    def make_node(name, number):
        Path(name).unlink(missing_ok=True)
        os.mknod(name, 0o600 | stat.S_IFBLK, number)

    def close(self):
        os.close(self.opened)
        self.bytes.close()
        Path(self.name).unlink()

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


def fit(state, drive, model=MODEL):
    """Puts the drive in the stand-in node."""
    state["blockdevices"].append({"path": drive.name, "type": "disk", "maj:min": drive.number()})
    state["smart"][drive.name] = {"model_name": model}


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
        """The job's reads and the one program with these settings, to pve-node-2 alone."""
        program = ["/usr/bin/python3", "-I", "-c", JOB.PROGRAM.read_text(), NEW, self.drive.number(), *settings]
        self.assertEqual([(node, shlex.split(line)) for node, line in self.sent()],
                         [("pve-node-2", words) for words in [*READS_SENT, program]])
        self.assertNodesUntouched()


class DiskSync(SentToTheNode):
    def setUp(self):
        super().setUp()
        shutil.rmtree(KEPT, ignore_errors=True)

    def start(self, change=None, drive=None, **settings):
        """The job on its way. `drive` is what the slow-drive library is told, and without it the drive is real."""
        state = nodes.healthy()
        fit(state, self.drive)
        if change:
            change(state)
        (nodes.FIXTURE / "state.json").write_text(json.dumps(state))
        ENVIRONMENT.unlink(missing_ok=True)
        if drive is not None:
            ENVIRONMENT.write_text("".join("export %s=%s\n" % (name, shlex.quote(str(value)))
                                           for name, value in {"LD_PRELOAD": SLOW_DRIVE, **drive}.items()))
        job = subprocess.Popen(["/usr/bin/python3", "-I", "-B", "-c", START, SCRIPT, json.dumps({**SHORT, **settings})],
                               env=self.env)
        self.addCleanup(job.wait)
        self.addCleanup(job.kill)
        return job

    def run_job(self, change=None, drive=None, **settings):
        """The exit status of a whole run, and the result it kept."""
        shutil.rmtree(KEPT, ignore_errors=True)
        status = self.start(change, drive, **settings).wait(timeout=120)
        [kept] = KEPT.iterdir()
        self.assertEqual(kept.stat().st_mode & 0o777, 0o600)
        return status, kept.read_text()

    def start_writing(self, **settings):
        """The job on its way, once its program writes."""
        job = self.start(drive={}, SECONDS=20, LIMIT=60, **settings)
        self.assertTrue(wait_for(lambda: any(os.pread(self.drive.opened, MIB, GIB))), "the test did not start")
        self.assertTrue(self.drive.holders())
        return job

    def assertGone(self):
        self.assertTrue(wait_for(lambda: not self.drive.holders()), "the program still has the drive")

    def test_a_fast_drive_passes_and_the_node_gets_only_reads_and_the_one_program(self):
        status, kept = self.run_job()
        self.assertEqual(status, 0, kept)
        self.assertRegex(kept, r"(?m)^alone: 50 of 50 syncs made, half within [0-9.]+ ms, 99 of 100 within [0-9.]+ ms, "
                               r"the longest [0-9.]+ ms$")
        self.assertRegex(kept, r"(?m)^beside the load: 50 of 50 syncs made,")
        self.assertRegex(kept, r"(?m)^load: [0-9.]+ of 64 MiB a second$")
        self.assertRegex(kept, r"\nPASS  the new WD_BLACK SN850X of pve-node-2 [^\n]*\n\Z")
        self.assertSentOnly("1", "64", "30", "15")

    def test_a_slow_drive_stops_the_move(self):
        # Each sync is two flushes, and the 50 of the first part are the flushes 1 to 100.
        cases = {
            "always over etcd's limit, with both flushes of a sync": (
                {"SYNC_US": 7500}, {"SLOW": JOB.SLOW}, {"alone, 99 of 100", "beside the load, 99 of 100"}),
            # At 35 ms each, the 50 of the second part fall behind by 770 ms.
            "only beside the load": ({"SLOW": "101:200:17500"}, {"SLOW": 400000}, {"beside the load, 99 of 100"}),
            # Two of a second each take the part and the second it waits for late syncs, so the other 48 are never made.
            "too slow to make every sync": (
                {"SLOW": "101:200:500000"}, {"STALLED": JOB.STALLED},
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
        status, kept = self.run_job(drive={"SLOW": "96:96:400000"})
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
        for what, cut in (("a record's", "2300:5"), ("a commit's", "4096:6"), ("the load's", "%d:10" % MIB)):
            with self.subTest(what):
                self.fit_another()
                status, kept = self.run_job(drive={"CUT": cut})
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. the test stopped on the node: a write was "
                              "cut short", kept)

    # What a run wrote stays, so a second run has to find another place, also after one that was killed.
    def test_each_run_keeps_to_a_place_of_its_own(self):
        before = {}
        for number, kill in enumerate((None, "pwrite:1", "fdatasync:150", None), 1):
            with self.subTest(number=number, kill=kill):
                # Four runs need more places than the drive's 3 GiB have.
                if number == 3:
                    self.fit_another()
                    before = {}
                status, kept = self.run_job(drive={"KILL_AT": kill} if kill else None)
                self.assertEqual(status, 1 if kill else 0, kept)
                if kill:
                    self.assertIn("nothing shows that etcd can run on pve-node-2. the test gave no readable answer", kept)
                self.assertGone()
                after = self.drive.used()
                self.assertEqual([at for at in before if after.get(at) != before[at]][:3], [])
                place = (2 - number % 2) * GIB
                new = sorted(after.keys() - before.keys())
                self.assertTrue(new and place <= new[0] and new[-1] < place + PLACE, (new[:1], new[-1:]))
                before = after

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

    # "chosen in a way that cannot hit the Sabrent or any drive that holds data"
    def test_a_drive_that_is_not_the_new_one_is_not_opened(self):
        def of(**facts):
            return lambda state: state["blockdevices"][-1].update(facts)

        def model(name):
            return lambda state: state["smart"][NEW].update(model_name=name)

        def two(state):
            state["blockdevices"].append({"path": "/dev/nvme2n1", "type": "disk", "maj:min": "259:9"})
            state["smart"]["/dev/nvme2n1"] = {"model_name": MODEL}

        none = "no empty WD_BLACK SN850X drives were found in pve-node-2, and there has to be one"
        cases = {
            "it is not fitted": (lambda state: state["blockdevices"].pop(), none),
            "it has a partition": (of(children=[{"path": NEW + "p1", "type": "part", "maj:min": "259:7"}]), none),
            "it has a volume": (of(children=[{"path": "/dev/mapper/new-data", "type": "lvm", "maj:min": "252:9"}]), none),
            "it is the Sabrent": (model("Sabrent Rocket 4.0 Plus"), none),
            "it is another model of the maker": (model("WD_BLACK SN850 2TB"), none),
            "its model was not read": (lambda state: state["smart"].pop(NEW), none),
            "two can be it": (two, none.replace("no", "2", 1)),
        }
        for what, (change, said) in cases.items():
            with self.subTest(what):
                (nodes.FIXTURE / "sshd-commands.log").write_text("")
                status, kept = self.run_job(change)
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. " + said, kept)
                self.assertEqual([line for _, line in self.sent() if "python3" in line], [])

    def test_a_drive_in_use_or_with_something_on_it_is_not_written(self):
        last = 3 * GIB - 1
        stopped = "the test stopped on the node: "
        blank, no_place = stopped + "the drive is not blank", stopped + "the drive has no blank place left"
        for what, places, said in (("its first byte", [0], blank), ("the end of its start", [64 * MIB - 1], blank),
                                   ("the start of its end", [last - 64 * MIB + 1], blank), ("its last byte", [last], blank),
                                   ("each place", [GIB, 2 * GIB + 66 * MIB - 1], no_place)):
            with self.subTest("something at " + what):
                self.fit_another()
                for place in places:
                    self.drive.write(place)
                before = self.drive.used()
                self.assertEqual(len(before), len(places))
                status, kept = self.run_job()
                self.assertEqual(status, 1, kept)
                self.assertIn(said, kept)
                self.assertEqual(self.drive.changed(before), [])

        self.fit_another()
        with self.subTest("another program has it"):
            held = os.open(NEW, os.O_RDWR | os.O_EXCL)
            status, kept = self.run_job()
            os.close(held)
            self.assertIn(stopped + "EBUSY", kept)
            self.assertEqual((status, self.drive.changed({})), (1, []))
        with self.subTest("another drive has its name since"):
            status, kept = self.run_job(lambda state: state["blockdevices"][-1].update({"maj:min": "7:4095"}))
            self.assertIn(stopped + "the drive is another one now", kept)
            self.assertEqual((status, self.drive.changed({})), (1, []))
        with self.subTest("a file system on it is mounted"):
            subprocess.run(["mkfs.ext4", "-q", NEW], check=True)
            with tempfile.TemporaryDirectory() as folder:
                subprocess.run(["mount", "-o", "ro", NEW, folder], check=True)
                before = self.drive.used()
                status, kept = self.run_job()
                changed = self.drive.changed(before)
                subprocess.run(["umount", folder], check=True)
            self.assertIn(stopped + "EBUSY", kept)
            self.assertEqual((status, changed), (1, []))
            self.assertTrue(before)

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
        self.assertGreater(entry["timeoutSeconds"], JOB.LIMIT + 60)


class OnlyTheNewDrive(unittest.TestCase):
    """Rule: the job writes only on the one empty WD_BLACK SN850X of the node, and there only where the drive reads as
    zeros, between a start and an end that read as zeros too."""

    def test_every_node_with_up_to_three_drives(self):
        kinds = list(itertools.product(("nvme", "sd"), ([], [{"path": "/dev/part", "type": "part", "maj:min": "259:99"}]),
                                       (MODEL, "Sabrent Rocket 4.0 Plus", None)))
        counted = 0
        for fitted in itertools.chain.from_iterable(itertools.product(kinds, repeat=count) for count in range(4)):
            tree, models, right = [], {}, []
            for number, (bus, on_it, model) in enumerate(fitted):
                path = "/dev/nvme%dn1" % number if bus == "nvme" else "/dev/sd" + "abc"[number]
                tree.append({"path": path, "type": "disk", "maj:min": "259:%d" % number, "children": on_it})
                models[path] = {} if model is None else {"model_name": model}
                if (bus, on_it, model) == ("nvme", [], MODEL):
                    right.append((path, "259:%d" % number))
            with mock.patch.multiple(JOB.READ, answer=lambda *_: json.dumps({"blockdevices": tree}),
                                     smartctl=lambda *words: models[words[-1]]):
                try:
                    chosen = [JOB.new_drive()]
                except JOB.Unproven:
                    chosen = []
            counted += 1
            if chosen != (right if len(right) == 1 else []):
                self.fail("%s was chosen from %s" % (chosen, fitted))
        self.assertEqual(counted, 1 + 12 + 12 ** 2 + 12 ** 3)

    # The real function on real files, with a block for a MiB: a start and an end of 2, a place of 3 at each fourth one.
    def test_every_way_to_use_a_drive_of_up_to_fourteen_blocks(self):
        with mock.patch.multiple(JOB.ON_NODE, MIB=1, EDGE=2, STEP=4), tempfile.TemporaryFile() as drive:
            for size in range(15):
                for used in range(2 ** size):
                    taken = {at for at in range(size) if used >> at & 1}
                    os.pwrite(drive.fileno(), bytes(at in taken for at in range(size)), 0)
                    drive.truncate(size)
                    free = [at for at in (4, 8) if at + 3 <= size - 2 and not taken & {at, at + 1, at + 2}]
                    right = free[0] if free and not taken & {0, 1, size - 2, size - 1} else None
                    try:
                        found = JOB.ON_NODE.blank_place(drive.fileno(), size, 3)
                    except JOB.ON_NODE.Stopped:
                        found = None
                    if found != right:
                        self.fail("%s of %d with %s used" % (found, size, sorted(taken)))


if __name__ == "__main__":
    unittest.main()
