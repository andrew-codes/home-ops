"""Runs inside home-ops-disk-sync.test.sh's container.

HOO-1163's goal: a job that "measures how fast pve-node-2's drive completes small synced writes", so that "the result
that stops the move" is fixed in code, "an unreadable or missing result fails", and its one temporary file goes "on
every exit". The nodes are the stand-ins of home-ops-pve-read-container.py. The program on the node is the real one,
on real files; a preloaded library stands for a slow or failing drive and kills the program at a chosen step."""
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess
import time
import unittest

nodes = SourceFileLoader("nodes", str(Path(__file__).with_name("home-ops-pve-read-container.py"))).load_module()
SCRIPT = "/source/scripts/bin/home-ops-disk-sync.py"
JOB = SourceFileLoader("disk_sync", SCRIPT).load_module()
ENVIRONMENT = nodes.FIXTURE / "node-environment"
SLOW_DRIVE = nodes.FIXTURE / "slow-drive.so"
KEPT = Path("/root/.local/state/home-ops/disk-sync")
MIB = 1024 ** 2
STORAGE = "/var/lib/vz"
# What the stand-in node's findmnt answers for the file storage.
DEVICE = Path(nodes.healthy()["findmnt"])
# Every read the job may send, and all to pve-node-2: which drives there are, and what `local` and `local-lvm` are on.
READS_SENT = [
    ["lsblk", "-J", "--tree", "-o", "PATH,TYPE,MAJ:MIN"],
    ["pvs", "--nolocking", "--config", "devices/hints=none", "--devicesfile=", "--reportformat", "json", "-o",
     "pv_name,vg_name"],
    ["pvesh", "--noproxy", "get", "/storage", "--output-format", "json"],
    ["findmnt", "-n", "-o", "SOURCE", "--target", STORAGE],
]
OWN_NAME_READ = ["pvesh", "--noproxy", "get", "/cluster/status", "--output-format", "json"]
# In a file system of its own, so that its used space is this job's alone.
COUNTED, SMALL = "/var/lib/counted", "/var/lib/small"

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
# KILL_AT="function:count" kills the process as soon as that call of the function has been made. The writes are counted
# by their size: HOLD="size:count" makes one take 512 ms, CUT="size:count" writes only half of one, and WRITES
# names a file that gets two microseconds for each write of 1 MiB: when its thread last read the clock, and when it began.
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

int posix_fallocate64(int file, off64_t offset, off64_t size) {
  int (*real)(int, off64_t, off64_t) = dlsym(RTLD_NEXT, "posix_fallocate64");
  int failed = real(file, offset, size);
  made("fallocate", 1);
  return failed;
}

int openat64(int folder, const char *path, int flags, ...) {
  va_list rest;
  va_start(rest, flags);
  int (*real)(int, const char *, int, ...) = dlsym(RTLD_NEXT, "openat64");
  int file = real(folder, path, flags, va_arg(rest, int));
  va_end(rest);
  if ((flags & O_TMPFILE) == O_TMPFILE) made("open", 1);
  return file;
}
"""


def setUpModule():
    nodes.setUpModule()
    source = SLOW_DRIVE.with_suffix(".c")
    source.write_text(SLOW_DRIVE_SOURCE)
    subprocess.run(["gcc", "-shared", "-fPIC", "-o", str(SLOW_DRIVE), str(source), "-ldl"], check=True)


def number(folder):
    """The number of the block device under a folder, as lsblk writes it."""
    device = os.stat(folder).st_dev
    return "%d:%d" % (os.major(device), os.minor(device))


def keep_files_in(state, folder):
    """Makes this folder the node's file storage, and DEVICE the block device under it, as on a real node."""
    state["storages"][0]["path"] = folder
    [volume] = state["blockdevices"][1]["children"][0]["children"]
    volume["maj:min"] = number(folder)


def used(folder):
    space = os.statvfs(folder)
    return (space.f_blocks - space.f_bfree) * space.f_frsize


def holders(folder):
    """The processes that have a file of the folder open, also one without a name."""
    found = set()
    for link in Path("/proc").glob("[0-9]*/fd/*"):
        try:
            if os.readlink(link).startswith(folder + "/"):
                found.add(int(link.parts[2]))
        except OSError:
            pass
    return found


def wait_for(what, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if what():
            return True
        time.sleep(0.01)
    return False


class SentToTheNode(nodes.OnNodes):
    def assertSentOnly(self, *settings, reads=READS_SENT):
        """The job's reads and the one program with these settings, to pve-node-2 alone."""
        program = ["/usr/bin/python3", "-I", "-c", JOB.PROGRAM.read_text(), STORAGE, number(STORAGE), *settings]
        self.assertEqual([(node, shlex.split(line)) for node, line in self.sent()],
                         [("pve-node-2", words) for words in [*reads, program]])
        self.assertNodesUntouched()


class DiskSync(SentToTheNode):
    def setUp(self):
        super().setUp()
        shutil.rmtree(KEPT, ignore_errors=True)
        ENVIRONMENT.unlink(missing_ok=True)

    def start(self, change=None, drive=None, **settings):
        """The job on its way. `drive` is what the slow-drive library is told, and without it the drive is real."""
        state = nodes.healthy()
        keep_files_in(state, STORAGE)
        if change:
            change(state)
        (nodes.FIXTURE / "state.json").write_text(json.dumps(state))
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
        status = self.start(change, drive, **settings).wait(timeout=120)
        [kept] = KEPT.iterdir()
        self.assertEqual(kept.stat().st_mode & 0o777, 0o600)
        return status, kept.read_text()

    def in_counted(self, state):
        keep_files_in(state, COUNTED)

    def assertNothingLeft(self, folder, before):
        # A process that was just killed gives its file back a moment after it is gone.
        wait_for(lambda: not holders(folder) and used(folder) == before)
        self.assertEqual((os.listdir(folder), holders(folder), used(folder)), ([], set(), before))

    def test_a_fast_drive_passes_and_the_node_gets_only_reads_and_the_one_program(self):
        status, kept = self.run_job()
        self.assertEqual(status, 0, kept)
        self.assertRegex(kept, r"(?m)^alone: 50 of 50 syncs made, half within [0-9.]+ ms, 99 of 100 within [0-9.]+ ms, "
                               r"the longest [0-9.]+ ms$")
        self.assertRegex(kept, r"(?m)^beside the load: 50 of 50 syncs made,")
        self.assertRegex(kept, r"(?m)^load: [0-9.]+ of 64 MiB a second$")
        self.assertRegex(kept, r"\nPASS  the drive under the VM disks of pve-node-2 [^\n]*\n\Z")
        self.assertSentOnly("1", "64", "30", "15")

    def test_a_slow_drive_stops_the_move(self):
        cases = {
            "always over etcd's limit": (
                {"SYNC_US": 15000}, {"SLOW": JOB.SLOW}, {"alone, 99 of 100", "beside the load, 99 of 100"}),
            # The 50 syncs alone and the one after the load's area was filled come first. At 35 ms each, the 50 of the
            # second part fall behind by 770 ms.
            "only beside the load": ({"SLOW": "52:101:35000"}, {"SLOW": 400000}, {"beside the load, 99 of 100"}),
            # Two of a second each take the part and the second it waits for late syncs, so the other 48 are never made.
            "too slow to make every sync": (
                {"SLOW": "52:101:1000000"}, {"STALLED": JOB.STALLED},
                {"beside the load, a sync took", "beside the load, not every sync was made"}),
            "one sync over the warning's threshold": ({"SLOW": "10:10:600000"}, {"STALLED": JOB.STALLED}, {"alone, a sync took"}),
            # One sync of 100 is slow, and the 49 that were due meanwhile waited too.
            "a stall between two samples": (
                {"SLOW": "10:10:1000000"}, {"SLOW": 500000, "SECONDS": 2}, {"alone, 99 of 100"}),
        }
        for what, (drive, limits, stops) in cases.items():
            with self.subTest(what):
                shutil.rmtree(KEPT, ignore_errors=True)
                status, kept = self.run_job(drive=drive, **limits)
                self.assertEqual(status, 1, kept)
                said = re.findall(r"(?m)^FAIL  do not move k8s-main: ((?:alone|beside the load), "
                                  r"(?:99 of 100|a sync took|not every sync was made))", kept)
                self.assertEqual((set(said), kept.count("FAIL")), (stops, len(stops)), kept)
                self.assertNotIn("PASS", kept)

    # A short hiccup when a part ends is within the limits, so the syncs behind it are late and not missing.
    def test_a_hiccup_as_a_part_ends_drops_no_sync(self):
        status, kept = self.run_job(drive={"SLOW": "48:48:400000"})
        self.assertRegex(kept, r"(?m)^alone: 50 of 50 syncs made, .*, the longest [4-9]\d\d\.\d\d ms$")
        self.assertEqual(status, 0, kept)

    # "with and without a bounded load": a write that takes long holds up others, and none of them may follow in a burst.
    # It takes 32.8 intervals of 1/64 second here, so even one that is made up for comes right before the next one.
    def test_the_load_never_comes_faster_than_its_pace(self):
        writes = nodes.FIXTURE / "writes"
        for what, held in (("the first fill of its area", 10), ("the load", 74)):
            with self.subTest(what):
                shutil.rmtree(KEPT, ignore_errors=True)
                writes.unlink(missing_ok=True)
                status, kept = self.run_job(self.in_counted, {"HOLD": "%d:%d" % (MIB, held), "WRITES": writes}, LEAST_LOAD=90)
                turns, began = zip(*(map(int, line.split()) for line in writes.read_text().splitlines()))
                self.assertGreater(len(began), 64 + 16)
                # Between all of them, so between the last of the fill and the first of the load too.
                by_clock, by_start = ([later - earlier for earlier, later in zip(times, times[1:])] for times in (turns, began))
                print("%s held up, %d writes. Least time between two: %d us by the program's clock, %d us by their starts. "
                      "From the fill to the load: %d us and %d us." % (
                          what, len(began), min(by_clock), min(by_start), by_clock[63], by_start[63]), flush=True)
                # An interval is 15625 microseconds. The load reads the clock twice before it writes, so a millisecond is
                # left for a computer that pauses in between. The starts are not judged: a write that the computer
                # starts late, by any time, comes closer to the next one.
                self.assertGreater(min(by_clock), 14625)
                # Half of the second part's load was held up and is not made up for.
                if held == 74:
                    self.assertEqual(status, 1, kept)
                    self.assertLessEqual(len(began), 64 + 33)
                    self.assertIn("FAIL  do not move k8s-main: the drive took less than 90 percent of the load", kept)

    # A full disk or a failing drive can take a part of a write and report no error.
    def test_a_write_that_is_cut_short_is_no_result(self):
        before = used(COUNTED)
        for what, cut in (("a sync's", "2300:5"), ("the first fill's", "%d:3" % MIB), ("the load's", "%d:70" % MIB)):
            with self.subTest(what):
                shutil.rmtree(KEPT, ignore_errors=True)
                status, kept = self.run_job(self.in_counted, {"CUT": cut})
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. the test stopped on the node: a write was "
                              "cut short", kept)
                self.assertNothingLeft(COUNTED, before)

    def test_a_run_leaves_no_file_and_never_shows_one(self):
        before, seen, most = used(COUNTED), set(), 0
        job = self.start(self.in_counted, {})
        while job.poll() is None:
            seen.update(os.listdir(COUNTED))
            most = max(most, used(COUNTED) - before)
        self.assertEqual((job.returncode, seen), (0, set()))
        # It did write its file: the load's 64 MiB and two parts of 50 syncs.
        self.assertTrue(64 * MIB < most < 65 * MIB, most)
        self.assertNothingLeft(COUNTED, before)

    def test_a_program_killed_at_each_of_seven_steps_leaves_no_file_and_the_job_fails(self):
        before = used(COUNTED)
        for step in ("open:1", "fallocate:1", "pwrite:1", "fdatasync:25", "pwrite:80", "fdatasync:51", "fdatasync:75"):
            with self.subTest(step):
                shutil.rmtree(KEPT, ignore_errors=True)
                status, kept = self.run_job(self.in_counted, {"KILL_AT": step})
                self.assertEqual(status, 1, kept)
                self.assertIn("nothing shows that etcd can run on pve-node-2. the test gave no readable answer", kept)
                self.assertNothingLeft(COUNTED, before)

    def test_a_killed_job_or_a_cut_connection_ends_the_program_and_leaves_no_file(self):
        before = used(COUNTED)
        for what in ("python3", "ssh"):
            with self.subTest(what):
                job = self.start(self.in_counted, {}, SECONDS=20, LIMIT=60)
                self.assertTrue(wait_for(lambda: used(COUNTED) - before > 64 * MIB), "the test did not start")
                ended = time.monotonic()
                if what == "python3":
                    job.kill()
                else:
                    subprocess.run(["pkill", "-KILL", "-P", str(job.pid), "-x", "ssh"], check=True)
                self.assertNotEqual(job.wait(timeout=20), 0)
                self.assertNothingLeft(COUNTED, before)
                # Well before the parts are over.
                self.assertLess(time.monotonic() - ended, 10)

    # A network that drops everything closes nothing, so the node's sshd still takes the job to be there.
    def test_a_job_that_falls_silent_ends_the_program_and_leaves_no_file(self):
        before = used(COUNTED)
        job = self.start(self.in_counted, {}, SECONDS=20, LIMIT=60, SILENT=3)
        self.assertTrue(wait_for(lambda: used(COUNTED) - before > 64 * MIB), "the test did not start")
        ssh = int(subprocess.run(["pgrep", "-P", str(job.pid), "-x", "ssh"], check=True, capture_output=True).stdout)
        # Heard every second, the program outlives the time of silence that ends it.
        time.sleep(5)
        self.assertTrue(holders(COUNTED))
        silent = time.monotonic()
        os.kill(ssh, signal.SIGSTOP)
        try:
            self.assertNothingLeft(COUNTED, before)
            self.assertLess(time.monotonic() - silent, 10)
            self.assertIsNone(job.poll())
        finally:
            os.kill(ssh, signal.SIGCONT)
        self.assertEqual(job.wait(timeout=20), 1)

    def test_a_drive_that_never_answers_ends_the_test_at_its_limit(self):
        before, started = used(COUNTED), time.monotonic()
        status, kept = self.run_job(self.in_counted, {"SLOW": "5:5:900000000"}, LIMIT=3)
        self.assertEqual(status, 1, kept)
        self.assertLess(time.monotonic() - started, 15)
        self.assertNothingLeft(COUNTED, before)

    def test_too_little_free_space_or_another_drive_stops_the_job_before_it_writes(self):
        def on_sda(state):
            state["blockdevices"][0]["children"] = [{"path": "/dev/sda1", "type": "part", "maj:min": "8:1"}]
            state["findmnt"] = "/dev/sda1"

        def over_two_drives(state):
            state["pvs"].append({"pv_name": "/dev/sda", "vg_name": "pve"})

        # As lsblk shows one volume that is spread over two drives: once under each.
        def files_over_two_drives(state):
            volumes = state["blockdevices"][1]["children"][0]["children"]
            state["blockdevices"][0]["children"] = [
                {"path": "/dev/sda1", "type": "part", "maj:min": "8:1", "children": volumes}]

        # Since lsblk was read, another file system came in the folder's place, and its device took over the name.
        def replaced_since(state):
            keep_files_in(state, COUNTED)
            state["storages"][0]["path"] = SMALL
            DEVICE.parent.mkdir(exist_ok=True)
            os.mknod(DEVICE, 0o600 | stat.S_IFBLK, os.stat(SMALL).st_dev)
            self.addCleanup(DEVICE.unlink)

        another = "local and local-lvm are not on one and the same drive of pve-node-2"
        cases = {
            "the files are on another drive": (on_sda, another),
            "the files are over two drives": (files_over_two_drives, another),
            "the VM disks are over two drives": (over_two_drives, another),
            "both are over the same two drives": (lambda s: (over_two_drives(s), files_over_two_drives(s)), another),
            "the VM storage is off": (lambda s: s["storages"][1].update(disable=1), another),
            "the VM storage is gone": (lambda s: s["storages"].pop(1), another),
            "the VM storage is of another node": (lambda s: s["storages"][1].update(nodes="pve-next"), another),
            "the file storage is gone": (lambda s: s["storages"].pop(0), another),
            "the folder is not on the device that was looked up": (
                replaced_since, "the test stopped on the node: the folder is on another file system"),
            "too little space": (lambda s: keep_files_in(s, SMALL), "the test stopped on the node: under 5 GiB is free"),
        }
        for what, (change, said) in cases.items():
            with self.subTest(what):
                shutil.rmtree(KEPT, ignore_errors=True)
                (nodes.FIXTURE / "sshd-commands.log").write_text("")
                before = used(SMALL)
                # Any file the program opened would be this process's last act.
                status, kept = self.run_job(change, {"KILL_AT": "open:1"})
                self.assertEqual(status, 1, kept)
                self.assertIn(said, kept)
                self.assertEqual(used(SMALL), before)
                self.assertEqual(any("python3" in line for _, line in self.sent()), "stopped on the node" in said)

    # "It touches no VM, no pve-next": nor a storage it does not need, so one that is broken does not stop the job.
    def test_another_storage_is_not_asked_for(self):
        def broken(state):
            state["storages"].append({"storage": "scratch", "type": "dir", "path": "/mnt/scratch"})
            state["gone"] = ["/mnt/scratch"]

        status, kept = self.run_job(broken)
        self.assertEqual(status, 0, kept)
        self.assertSentOnly("1", "64", "30", "15")

    # HOO-1501's goal, "check sibling jobs for the same identifier mismatch": a storage is limited to a node by its name
    # in Proxmox, which the job then asks the node for, and no other node.
    def test_a_storage_limited_to_the_node_is_found(self):
        status, kept = self.run_job(lambda s: s["storages"][1].update(nodes="pve-next," + nodes.TARGET))
        self.assertEqual(status, 0, kept)
        self.assertSentOnly("1", "64", "30", "15", reads=[*READS_SENT[:3], OWN_NAME_READ, *READS_SENT[3:]])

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


if __name__ == "__main__":
    unittest.main()
