"""Run by home-ops-token.test.sh. As root it lays out the programs the launcher takes, then runs the test as the
account that runs the launcher, so that /proc refuses what it refuses any program of that account."""
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import unittest
from pathlib import Path

ACCOUNT = 1000
HOME = Path("/home/node")
REPO = HOME / "repo"
SEEN = Path("/tmp/seen")
TOKEN = "disposable-token-marker"
NODE = HOME / ".volta/tools/image/node/26.15.1/bin/node"

# What the real op does that matters here: it is given the token in its environment, and it leaves a program
# running that keeps that environment. It waits at each call until the test has looked at /proc.
OP = r"""
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void note(const char *name, const char *text) {
    char path[256], written[256];
    snprintf(path, sizeof path, "/tmp/seen/.%s", name);
    snprintf(written, sizeof written, "/tmp/seen/%s", name);
    FILE *file = fopen(path, "w");
    fputs(text, file);
    fclose(file);
    rename(path, written);
}

int main(int argc, char **argv) {
    const char *token = getenv("OP_SERVICE_ACCOUNT_TOKEN"), *bus = getenv("DBUS_SESSION_BUS_ADDRESS");
    const char *call = "";
    for (int i = 1; i < argc; i++)
        if (!strcmp(argv[i], "vault") || !strcmp(argv[i], "item") || !strcmp(argv[i], "read")) {
            call = argv[i];
            break;
        }
    if (!token || strcmp(token, "disposable-token-marker") || !bus || strcmp(bus, "disabled:"))
        return 9;
    pid_t daemon = fork();
    if (!daemon) {
        setsid();
        fclose(stdin);
        fclose(stdout);
        fclose(stderr);
        sleep(300);
        _exit(0);
    }
    char name[64], pids[64], release[128];
    snprintf(name, sizeof name, "waiting-%s", call);
    snprintf(pids, sizeof pids, "%d %d", getpid(), daemon);
    note(name, pids);
    snprintf(release, sizeof release, "/tmp/seen/go-%s", call);
    while (access(release, F_OK))
        usleep(20000);
    if (!strcmp(call, "vault"))
        puts("[{\"name\":\"home-ops\",\"id\":\"vhomeops\"},{\"name\":\"agents\",\"id\":\"vagents\"}]");
    else if (!strcmp(call, "item"))
        puts("[{\"title\":\"pbs\",\"id\":\"ipbs\"}]");
    else
        fputs("stand-in password", stdout);
    return 0;
}
"""

JOB = {"changes": False, "firstmate": True, "timeoutSeconds": 60, "reads": ["op://home-ops/pbs/password"],
       "command": ["/bin/sh", "-c", "echo $$ $$ >/tmp/seen/.job && mv /tmp/seen/.job /tmp/seen/waiting-job && "
                                    "while [ ! -e /tmp/seen/go-job ]; do sleep 0.05; done"]}


# Runs the launcher so that a cancellation reaches it just as it ends what op left running, after the reads.
CANCEL_IN_CLEANUP = """
import os, runpy, signal, sys
kill, cancelled = os.kill, []
def kill_after_a_cancellation(pid, number):
    if not cancelled:
        cancelled.append(True)
        signal.raise_signal(signal.SIGTERM)
    kill(pid, number)
os.kill = kill_after_a_cancellation
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""

# Leaves a program outside the job's process group, as a playbook run with its own stop signal does. It writes its
# number once it is in a group of its own, and the job waits for that, so that the job's end cannot take it along.
DETACHED = dict(JOB, command=["/bin/sh", "-c",
                              "setsid sh -c 'echo $$ >/tmp/seen/.d && mv /tmp/seen/.d /tmp/seen/detached && "
                              "exec sleep 300' >/dev/null 2>&1 </dev/null & "
                              "while [ ! -e /tmp/seen/detached ]; do sleep 0.05; done"])


def holding():
    """The processes of this account, other than this one, whose environment or command line shows the token."""
    found, looked = [], 0
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        for name in ("environ", "cmdline"):
            try:
                content = (entry / name).read_bytes()
            except OSError:
                continue
            looked += 1
            if TOKEN.encode() in content:
                found.append((int(entry.name), name))
    assert looked, "nothing in /proc could be read, so the scan shows nothing"
    return found


class Token(unittest.TestCase):
    def setUp(self):
        # After a run no other program of the account may be left, and a scan that reads none shows nothing.
        bystander = subprocess.Popen(["sleep", "300"], env={})
        self.addCleanup(bystander.wait)
        self.addCleanup(bystander.kill)

    def receipt(self):
        path = HOME / "receipt"
        return path.read_text() if path.exists() else "no receipt"

    def assertClosed(self, pid):
        for name in ("environ", "mem"):
            with self.subTest(pid=pid, file=name), self.assertRaises(PermissionError):
                with open("/proc/%d/%s" % (pid, name), "rb") as file:
                    file.read(1)

    # The scan sees a token that a program does hold in the open.
    def test_requested_the_scan_sees_a_readable_token(self):
        plain = subprocess.Popen(["sleep", "30"], env={"OP_SERVICE_ACCOUNT_TOKEN": TOKEN})
        try:
            self.assertIn((plain.pid, "environ"), holding())
        finally:
            plain.kill()
            plain.wait()

    def assertNoneLeft(self, pids):
        self.assertEqual([pid for pid in pids if Path("/proc/%d" % pid).exists()], [])

    def run_to_end(self, job, calls, through=()):
        """Runs `job`, looking at /proc at each of `calls`, where it waits. Returns the exit status, and the
        programs op had left running. `through` is a command that runs the launcher."""
        for path in SEEN.iterdir():
            path.unlink()
        (HOME / "receipt").unlink(missing_ok=True)
        revision = subprocess.run(["git", "-C", str(REPO), "rev-parse", "HEAD"], capture_output=True, text=True,
                                  check=True).stdout.strip()
        launcher = subprocess.Popen(
            [*through, str(REPO / "scripts/bin/with-home-ops-secrets"), "--revision", revision, "--receipt",
             str(HOME / "receipt"), "--job", job],
            cwd=REPO, env={"HOME": str(HOME), "OP_SERVICE_ACCOUNT_TOKEN": TOKEN})
        daemons = []
        try:
            for call in calls:
                deadline = time.monotonic() + 30
                while not (SEEN / ("waiting-" + call)).exists():
                    if launcher.poll() is not None:
                        self.fail("the run ended with %s before %s: %s" % (launcher.returncode, call, self.receipt()))
                    self.assertLess(time.monotonic(), deadline, call)
                    time.sleep(0.02)
                pid, daemon = map(int, (SEEN / ("waiting-" + call)).read_text().split())
                with self.subTest(job=job, at=call):
                    self.assertEqual(holding(), [])
                    self.assertClosed(launcher.pid)
                    if call == "job":
                        self.assertNoneLeft(daemons)
                    else:
                        self.assertClosed(pid)
                        self.assertClosed(daemon)
                        daemons.append(daemon)
                (SEEN / ("go-" + call)).touch()
            return launcher.wait(timeout=30), daemons
        finally:
            launcher.kill()

    # HOO-1147: "Set PR_SET_DUMPABLE to 0 before reading the token, so other programs of the account cannot read
    # it from /proc. Prove it with a stand-in value." Looked at each time op holds the token and while the job runs.
    def test_requested_no_other_program_of_the_account_can_read_the_token(self):
        status, daemons = self.run_to_end("stand-in:hold", ("vault", "item", "read", "job"))
        self.assertEqual(status, 0, self.receipt())
        self.assertEqual(len(daemons), 3)

    # HOO-1147, the reviewed scenario for the token: "no process is left holding it", "during the run or after it".
    # What op leaves running keeps the token in its environment, so none of it may outlive the reads, whether
    # they succeed or not.
    def test_requested_nothing_op_started_is_left_after_the_run(self):
        for job, calls, stage in (("stand-in:hold", ("vault", "item", "read", "job"), "STAGE=OK"),
                                  ("stand-in:absent", ("vault", "item"), "STAGE=ITEM_LOOKUP")):
            with self.subTest(job=job):
                _, daemons = self.run_to_end(job, calls)
                self.assertIn(stage, self.receipt())
                self.assertTrue(daemons)
                self.assertNoneLeft(daemons)
                self.assertEqual(holding(), [])

    # The review of HOO-1147: the cleanup finishes when the run is cancelled during it. An uncatchable kill is not
    # covered.
    def test_requested_a_cancellation_during_the_cleanup_leaves_nothing_op_started(self):
        status, daemons = self.run_to_end("stand-in:hold", ("vault", "item", "read"),
                                          through=(sys.executable, "-I", "-c", CANCEL_IN_CLEANUP))
        self.assertEqual(status, 1, self.receipt())
        self.assertIn("STAGE=VAULT_READ", self.receipt())
        self.assertFalse((SEEN / "waiting-job").exists())
        self.assertEqual(len(daemons), 3)
        self.assertNoneLeft(daemons)
        self.assertEqual(holding(), [])

    # The review of HOO-1147: the launcher ends only what the reads left. The job guide keeps a program that leaves
    # the job's process group for the job to stop.
    def test_requested_a_program_the_job_detaches_is_left_running(self):
        status, daemons = self.run_to_end("stand-in:detached", ("vault", "item", "read"))
        pid = int((SEEN / "detached").read_text())
        status_of = Path("/proc/%d/stat" % pid)
        self.addCleanup(lambda: status_of.exists() and os.kill(pid, signal.SIGKILL))
        self.assertEqual(status, 0, self.receipt())
        self.assertNoneLeft(daemons)
        # Its state follows the name in parentheses: an ended process is gone, or a zombie until it is collected.
        state = status_of.read_text().rsplit(")", 1)[1].split()[0] if status_of.exists() else "gone"
        self.assertNotIn(state, ("gone", "Z", "X"))


def arrange():
    for folder in (NODE.parent, HOME / ".nix-profile/bin", REPO / "scripts/bin", SEEN,
                   Path("/nix/store/stand-in/bin")):
        folder.mkdir(parents=True, exist_ok=True)
    NODE.write_text("#!/bin/sh\necho v26.15.1\n")
    NODE.chmod(0o755)
    Path("/tmp/op.c").write_text(OP)
    subprocess.run(["gcc", "-o", "/nix/store/stand-in/bin/op", "/tmp/op.c"], check=True)
    (HOME / ".nix-profile/bin/op").symlink_to("/nix/store/stand-in/bin/op")
    jobs = {"stand-in:hold": JOB, "stand-in:absent": dict(JOB, reads=["op://home-ops/absent/password"]),
            "stand-in:detached": DETACHED}
    (REPO / "scripts/bin/home-ops-jobs.json").write_text(json.dumps(jobs))
    # The fixture's copy of the launcher takes these jobs' own routes as reviewed.
    launcher = Path(shutil.copy("/source/bin/with-home-ops-secrets", REPO / "scripts/bin/"))
    routes = {name: ({"changes": False, "command": job["command"]}, []) for name, job in jobs.items()}
    before, after = launcher.read_text().split("\nif __name__ == '__main__':\n")
    launcher.write_text("%s\nFIRSTMATE_ROUTES.update(%r)\n\nif __name__ == '__main__':\n%s" % (before, routes, after))
    subprocess.run(["chown", "-R", "%d:%d" % (ACCOUNT, ACCOUNT), str(HOME), str(SEEN)], check=True)
    git = ["setpriv", "--reuid=%d" % ACCOUNT, "--regid=%d" % ACCOUNT, "--clear-groups", "git", "-C", str(REPO)]
    for words in (["init", "-q"], ["add", "-A"],
                  ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"]):
        subprocess.run(git + words, env={"HOME": str(HOME), "PATH": "/usr/bin:/bin"}, check=True)


if __name__ == "__main__":
    if os.getuid() == 0:
        arrange()
        os.execvp("setpriv", ["setpriv", "--reuid=%d" % ACCOUNT, "--regid=%d" % ACCOUNT, "--clear-groups",
                              sys.executable, "-B", __file__])
    unittest.main(verbosity=2)
