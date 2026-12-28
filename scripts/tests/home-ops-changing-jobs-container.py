"""Runs inside home-ops-changing-jobs.test.sh's container, on the harness of home-ops-jobs-container.py.

HOO-1197's two rules for a job that changes a machine:
- "only one job that changes a machine runs at a time";
- "no changing job starts if its time limit passes the 11:00 PM Infinitary update, and a changing job stops at its
  limit".
"Both must still hold when the process watching the job dies." """
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import stat
import subprocess
import threading
import time

harness = SourceFileLoader("harness", str(Path(__file__).with_name("home-ops-jobs-container.py"))).load_module()
Harness, FIXTURE, REPO, SEEN, VAULT, CLOCK, NOON, running = (
    getattr(harness, name) for name in ("Harness", "FIXTURE", "REPO", "SEEN", "VAULT", "CLOCK", "NOON", "running"))

UNIT = "home-ops-changing-job.service"
SYSTEMD = {"PATH": "/usr/bin:/bin", "XDG_RUNTIME_DIR": "/run/user/%d" % os.getuid()}
LOGIN = {"sshKeys": ["op://home-ops/mac-mini-firstmate-ssh/private key?ssh-format=openssh"]}
# The limit of the job whose watcher is lost, in seconds, and how long after its start nothing of it may be left. The
# two seconds are for a busy computer to notice; the launcher's own allowances are longer and are not to be used up.
LIMIT = 3
GONE = LIMIT + 2

# Moves the clock on while the job's key loads, as a slow preparation would. While `slow-key` is there it holds the key
# on its way, and says so with `key-held`.
SSH_ADD = r'''#!/usr/bin/python3 -I
import json, os, sys, time
while sys.argv[1:] == ["-"] and os.path.exists("/fixture/vault/slow-key"):
    open("/fixture/vault/key-held", "w").close()
    time.sleep(0.02)
later = json.load(open("/fixture/vault/behaviour.json")).get("prepared_at")
if sys.argv[1:] == ["-"] and later:
    open("/fixture/vault/clock", "w").write(str(later))
os.execv("/usr/bin/ssh-add.real", ["ssh-add"] + sys.argv[1:])
'''

# Holds `--run` before any of its own code runs, as a slow start of Python would. In every Python of the container.
SLOW_START = """
import sys
while "--run" in sys.orig_argv and os.path.exists("/fixture/vault/slow-start"):
    time.sleep(0.02)
"""

# Holds back the answer to one question, asked while `answer-late` is there, until `answered` is gone.
SYSTEMCTL = r'''#!/usr/bin/python3 -I
import os, subprocess, sys, time
late, asked, answered = ("/fixture/vault/" + name for name in ("answer-late", "asked", "answered"))
try:
    os.rename(late, asked)
except OSError:
    os.execv("/usr/bin/systemctl.real", ["systemctl"] + sys.argv[1:])
answer = subprocess.run(["/usr/bin/systemctl.real"] + sys.argv[1:], stdout=subprocess.PIPE)
os.rename(asked, answered)
while os.path.exists(answered):
    time.sleep(0.02)
sys.stdout.buffer.write(answer.stdout)
sys.exit(answer.returncode)
'''


def descendants(pid):
    """The running processes below this one, by command name."""
    parents = {}
    for path in Path("/proc").glob("[0-9]*/stat"):
        try:
            name, rest = path.read_text().split("(", 1)[1].rsplit(")", 1)
        except OSError:
            continue
        parents[int(path.parent.name)] = (int(rest.split()[1]), name)
    found, wanted = {}, {pid}
    while wanted:
        below = {child for child, (parent, _) in parents.items() if parent in wanted}
        found.update({parents[child][1]: child for child in below})
        wanted = below
    return found


class ChangingJobs(Harness):
    stand_ins = {
        "stand-in:change": {"changes": True, "firstmate": True, "timeoutSeconds": 60, "target": "stand-in:change", **LOGIN},
        "stand-in:brief": {"changes": True, "firstmate": True, "timeoutSeconds": LIMIT, "target": "stand-in:brief", **LOGIN},
        "stand-in:no-login": {"changes": True, "firstmate": True, "timeoutSeconds": 60, "target": "stand-in:no-login"},
    }

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        for name, text in (("ssh-add", SSH_ADD), ("systemctl", SYSTEMCTL)):
            shutil.move("/usr/bin/" + name, "/usr/bin/%s.real" % name)
            Path("/usr/bin/" + name).write_text(text)
            os.chmod("/usr/bin/" + name, 0o755)
        with open("/etc/python3.12/sitecustomize.py", "a") as site:
            site.write(SLOW_START)

    def tearDown(self):
        subprocess.run(["systemctl", "--user", "stop", UNIT], env=SYSTEMD, stderr=subprocess.DEVNULL)
        for name in ("hold", "slow-start", "slow-key", "key-held", "answer-late", "asked", "answered"):
            (VAULT / name).unlink(missing_ok=True)
        # A killed launcher leaves its folder behind.
        for left in Path("/tmp").glob("hop*"):
            shutil.rmtree(left, ignore_errors=True)

    def launch(self, job, receipt="first", **behaviour):
        """A run of `job`, on its way to its start."""
        (VAULT / "behaviour.json").write_text(json.dumps(behaviour))
        command, env = self.command(job, *self.inputs(job))
        command[command.index("--receipt") + 1] = str(FIXTURE / "out" / receipt)
        launcher = subprocess.Popen(command, cwd=REPO, env=env)

        def end():
            if launcher.poll() is None:
                launcher.send_signal(signal.SIGCONT)
                launcher.kill()
                launcher.wait()
        self.addCleanup(end)
        return launcher

    def start(self, job, receipt="first", **behaviour):
        """A run of `job` whose job has started."""
        before = set(SEEN.iterdir())
        launcher = self.launch(job, receipt, **behaviour)
        self.wait_for(lambda: set(SEEN.iterdir()) - before)
        launcher.job = self.child(before)
        (VAULT / "behaviour.json").write_text("{}")
        return launcher

    def child(self, before):
        # The file is there before what it holds.
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                [path] = set(SEEN.iterdir()) - before
                return json.loads(path.read_text())
            except json.JSONDecodeError:
                time.sleep(0.02)
        raise AssertionError("the job left no whole record")

    def wait_for(self, reached, seconds=120):
        deadline = time.monotonic() + seconds
        while not reached():
            self.assertLess(time.monotonic(), deadline, "waited too long")
            time.sleep(0.05)

    def receipt(self, name):
        return dict(line.split("=", 1) for line in (FIXTURE / "out" / name).read_text().splitlines())

    def second(self, job):
        """Runs `job` to its end: its exit status, its stage, and whether it reached the vault and started."""
        (FIXTURE / "out/receipt").unlink(missing_ok=True)
        before, asked = set(SEEN.iterdir()), len(self.calls())
        code, receipt = self.run_job(job, *self.inputs(job))
        return code, receipt["STAGE"], len(self.calls()) > asked, bool(set(SEEN.iterdir()) - before)

    def active(self):
        return subprocess.run(["systemctl", "--user", "show", "--value", "--property=ActiveState", UNIT], env=SYSTEMD,
                              capture_output=True, text=True, check=True).stdout.strip() != "inactive"

    REFUSED, RAN = (1, "BUSY", False, False), (0, "OK", True, True)

    def test_requested_no_changing_job_starts_while_another_runs(self):
        first = self.start("stand-in:change", sleep=600)
        for other in ("stand-in:change", "stand-in:brief", "mac-mini:deploy-crew-tools"):
            with self.subTest(second=other):
                self.assertEqual(self.second(other), self.REFUSED)
        with self.subTest("a job that changes nothing"):
            self.assertEqual(self.second("mac-mini:verify"), self.RAN)
        with self.subTest("the first job runs on"):
            self.assertIn(first.job["pid"], running())
            self.assertIsNone(first.poll())
        with self.subTest("a cancelled run ends with everything it started"):
            first.send_signal(signal.SIGTERM)
            self.assertEqual(first.wait(timeout=60), 1)
            self.assertFalse(self.active())
            self.assertNotIn(first.job["pid"], running())
            self.assertNoAgent()
        with self.subTest("then the next one runs"):
            self.assertEqual(self.second("mac-mini:deploy-crew-tools"), self.RAN)

    # HOO-1276, cancel-successor: "bind cancellation to the exact invocation". The first run ends, and the next starts,
    # between the first launcher's question whether the unit is still its own and what it does with the answer.
    def test_requested_a_late_cancellation_leaves_the_next_job_alone(self):
        first = self.start("stand-in:change", sleep=600)
        (VAULT / "answer-late").touch()
        first.send_signal(signal.SIGTERM)
        self.wait_for((VAULT / "answered").exists)
        os.kill(first.job["parent"], signal.SIGKILL)
        self.wait_for(lambda: first.job["pid"] not in running() and not self.active())
        later = self.start("mac-mini:deploy-crew-tools", "later", sleep=5)
        (VAULT / "answered").unlink()
        self.assertEqual(first.wait(timeout=60), 1)
        self.assertIn(later.job["pid"], running())
        self.assertEqual(later.wait(timeout=60), 0)
        self.assertEqual(self.receipt("later")["STAGE"], "OK")

    # Both runs have passed the check before the vault, so only the unit's name is left to keep them apart.
    def test_requested_two_changing_jobs_started_together_do_not_both_run(self):
        for attempt in range(5):
            with self.subTest(attempt=attempt):
                self.reset()
                (VAULT / "hold").touch()
                # Each lasts longer than the other takes to be refused.
                runs = [self.launch(job, job, sleep=3) for job in ("stand-in:change", "mac-mini:deploy-crew-tools")]
                self.wait_for(lambda: len(self.calls()) == 2)
                (VAULT / "hold").unlink()
                codes = sorted(run.wait(timeout=60) for run in runs)
                stages = sorted(self.receipt(job)["STAGE"] for job in ("stand-in:change", "mac-mini:deploy-crew-tools"))
                self.assertEqual((codes, stages), ([0, 1], ["BUSY", "OK"]))
                self.assertEqual(len(self.seen()), 1)

    def watcher_lost(self, watcher, how, freed=GONE):
        """Kills or freezes one of the processes a running job hangs from. The job has a child that left its process
        group and ignores the signal to stop. `freed` is when the next job may start at the latest."""
        self.reset()
        first = self.start("stand-in:brief", sleep=600, escape=True)
        began = time.monotonic()
        below = dict(descendants(first.pid), launcher=first.pid, run=first.job["parent"])
        below["ssh-agent"] = next(pid for pid, name in running().items() if name == "ssh-agent")
        os.kill(below[watcher], how)
        mine, refused, ended = {first.job["pid"], first.job["left"]}, 0, []

        def watch():
            while mine & set(running()):
                time.sleep(0.2)
            ended.append(time.monotonic() - began)
        watching = threading.Thread(target=watch, daemon=True)
        watching.start()
        while True:
            alive = mine & set(running())
            result = self.second("stand-in:change")
            if result == self.RAN:
                break
            # The last of the first job may end between the two looks, never the other way round.
            self.assertEqual(result, self.REFUSED)
            refused += bool(alive)
            self.assertLess(time.monotonic() - began, freed + 15, "still refused, with %s alive" % alive)
        # With the run's own process systemd ends the others at once, maybe before the first look.
        if (watcher, how) != ("run", signal.SIGKILL):
            self.assertGreater(refused, 0)
        # "Runs at a time": what the second job itself saw when it started.
        self.assertEqual(self.child(set(SEEN.iterdir()) - {self.newest()})["earlier"], [])
        self.assertNotIn(below["run"], running())
        watching.join(10)
        self.assertLess(ended[0], GONE)
        return first

    def newest(self):
        return max(SEEN.iterdir(), key=lambda path: path.stat().st_mtime_ns)

    def test_requested_the_rules_hold_when_the_launcher_is_killed(self):
        self.watcher_lost("launcher", signal.SIGKILL)

    def test_requested_the_rules_hold_when_the_launcher_is_frozen(self):
        first = self.watcher_lost("launcher", signal.SIGSTOP)
        # Awake again, it ends what is left of its own run, and nothing of the one that has the unit now.
        later = self.start("stand-in:change", "later", sleep=5)
        first.send_signal(signal.SIGCONT)
        self.assertEqual(first.wait(timeout=30), 1)
        self.assertIn(later.job["pid"], running())
        self.assertEqual(later.wait(timeout=30), 0)
        self.assertEqual(self.receipt("later")["STAGE"], "OK")

    def test_requested_the_rules_hold_when_systemd_run_is_killed(self):
        first = self.watcher_lost("systemd-run", signal.SIGKILL)
        self.assertEqual(first.wait(timeout=30), 1)

    # It holds the unit's name, not the job, until the launcher kills it: 40 seconds after the limit the launcher asks it
    # to stop, and waits for that 25 and then 8 seconds more.
    def test_requested_the_rules_hold_when_systemd_run_is_frozen(self):
        self.watcher_lost("systemd-run", signal.SIGSTOP, freed=LIMIT + 40 + 25 + 8)

    def test_requested_the_rules_hold_when_the_runs_own_process_is_killed(self):
        first = self.watcher_lost("run", signal.SIGKILL)
        self.assertEqual(first.wait(timeout=30), 1)

    # Nothing but systemd is left to end this one.
    def test_requested_the_rules_hold_when_the_runs_own_process_is_frozen(self):
        first = self.watcher_lost("run", signal.SIGSTOP)
        self.assertEqual(first.wait(timeout=30), 1)
        self.assertEqual(self.receipt("first")["STAGE"], "TIMEOUT")

    def test_requested_the_rules_hold_when_the_agent_is_killed(self):
        self.watcher_lost("ssh-agent", signal.SIGKILL)

    def test_requested_a_changing_job_stops_at_its_limit(self):
        first = self.start("stand-in:brief", sleep=600, escape=True)
        self.wait_for(lambda: not {first.job["pid"], first.job["left"]} & set(running()), GONE)
        self.assertEqual(first.wait(timeout=30), 1)
        self.assertEqual(self.receipt("first")["STAGE"], "TIMEOUT")
        self.assertNoAgent()

    # The Mac mini's deploy may run for 30 minutes, and systemd has 10 seconds more to see the last of it gone.
    def test_requested_no_changing_job_starts_that_may_run_into_the_update(self):
        last = 10 * 3600 + 29 * 60 + 49
        for after_noon, stage in ((last, "OK"), (last + 1, "UPDATE_WINDOW"), (11 * 3600, "UPDATE_WINDOW"),
                                  (12 * 3600 - 1, "UPDATE_WINDOW"), (12 * 3600, "OK")):
            with self.subTest(after_noon=after_noon):
                self.reset()
                CLOCK.write_text(str(NOON + after_noon))
                ran = stage == "OK"
                self.assertEqual(self.second("mac-mini:deploy-crew-tools"), (0 if ran else 1, stage, ran, ran))
        # This job may run for one minute. The clock passes its last safe start while its key loads.
        for prepared, stage in ((11 * 3600 - 71, "OK"), (11 * 3600 - 70, "UPDATE_WINDOW")):
            with self.subTest(prepared_after_noon=prepared):
                self.reset(prepared_at=NOON + prepared)
                ran = stage == "OK"
                self.assertEqual(self.second("stand-in:change"), (0 if ran else 1, stage, True, ran))
                self.assertNoAgent()
        with self.subTest("a job that changes nothing starts at any time"):
            self.reset()
            CLOCK.write_text(str(NOON + 11 * 3600))
            self.assertEqual(self.second("mac-mini:verify"), self.RAN)

    # "Keep the captain's own Mac runs working": there is no unit there, and no update to stay clear of.
    def test_requested_a_run_on_the_owners_mac_uses_neither_rule(self):
        self.start("stand-in:change", sleep=600)
        CLOCK.write_text(str(NOON + 11 * 3600))
        (FIXTURE / "out/receipt").unlink(missing_ok=True)
        code, receipt = self.run_job("pbs:deploy", *self.inputs("pbs:deploy"), platform="darwin")
        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), receipt)
        [child] = [child for child in self.seen() if "pbs:deploy" in child["argv"]]
        self.assertNotIn(UNIT, child["cgroup"])

    def test_requested_a_changing_job_does_not_start_without_systemd(self):
        # The manager's own socket and the message bus are both in this folder.
        sockets = Path(SYSTEMD["XDG_RUNTIME_DIR"])
        away = sockets.rename(sockets.with_name("away"))
        try:
            self.assertEqual(self.second("stand-in:change"), (1, "UNIT", False, False))
        finally:
            away.rename(sockets)

    def held(self, job):
        """A run of `job` whose `--run` has started and has not yet run any code of its own, and that process."""
        (VAULT / "slow-start").touch()
        launcher = self.launch(job)
        found = []

        def at_run():
            for path in Path("/proc").glob("[0-9]*/cmdline"):
                try:
                    words = path.read_bytes().split(b"\0")
                except OSError:
                    continue
                if words[0].startswith(b"/usr/bin/python3") and b"--run" in words:
                    found.append(int(path.parent.name))
            return found
        self.wait_for(at_run, 30)
        return launcher, found[0]

    def reachable(self):
        """Everything another program of the account can take while a run starts: what each process was started with,
        what is in the pipes it holds, and what the launcher answers at its socket."""
        taken = []
        for process in Path("/proc").glob("[0-9]*"):
            if int(process.name) == os.getpid():
                continue
            for path in (process / "cmdline", process / "environ"):
                try:
                    taken.append(path.read_bytes())
                except OSError:
                    pass
            try:
                for held in (process / "fd").iterdir():
                    if stat.S_ISFIFO(held.stat().st_mode):
                        with open(os.open(held, os.O_RDONLY | os.O_NONBLOCK), "rb", 0) as pipe:
                            taken.append(pipe.read(1 << 20) or b"")
            except OSError:
                continue
        for path in Path("/tmp").glob("hop-*/request.sock"):
            with socket.socket(socket.AF_UNIX) as thief:
                thief.settimeout(2)
                thief.connect(str(path))
                try:
                    taken += iter(lambda: thief.recv(65536), b"")
                except socket.timeout:
                    pass
        return b"".join(taken)

    def assertOutOfReach(self, private, process):
        """Other programs can take none of the private keys while `process`, words of its command line, is there."""
        taken = b""
        for _ in range(3):
            taken += self.reachable()
            time.sleep(0.3)
        self.assertIn(process, taken)
        self.assertEqual([key for key in private if key.encode() in taken], [])

    # HOO-1276, unit-secret-pipe: "keep the systemd relay out of the secret channel and test that boundary with a
    # canary", which is the private key of the job's login. A job that only reads starts in no unit.
    # HOO-1276, ssh-key-load-pipe: "extend the stand-in canary through actual key loading", to ssh-add, which then puts
    # the key into the agent.
    def test_requested_no_other_program_can_take_a_jobs_secrets_while_it_starts(self):
        for job in ("mac-mini:deploy-crew-tools", "mac-mini:verify"):
            with self.subTest(job=job):
                private = self.reset()["private"]
                (VAULT / "slow-key").touch()
                launcher, _ = self.held(job)
                self.assertOutOfReach(private, b"--run")
                (VAULT / "slow-start").unlink()
                self.wait_for((VAULT / "key-held").exists)
                self.assertOutOfReach(private, b"/usr/bin/ssh-add")
                (VAULT / "slow-key").unlink()
                self.assertEqual(launcher.wait(timeout=60), 0)
                (VAULT / "key-held").unlink()
                [child] = self.seen()
                self.assertIn(self.items["home-ops"]["mac-mini-firstmate-ssh"]["public key"].split()[1], child["agent"])

    # A standing rule of this repository: "crew ssh never uses a key from the 1Password app", whose agent a desktop
    # session's systemd names. A unit starts with the manager's variables, so this reads those of the unit's own process,
    # which filters once more what it hands the job.
    def test_requested_a_changing_jobs_unit_takes_nothing_of_the_systemd_managers_environment(self):
        launcher, run = self.held("stand-in:no-login")
        names = {word.split(b"=")[0].decode() for word in Path("/proc/%d/environ" % run).read_bytes().split(b"\0") if word}
        self.assertIn("OP_VAULT", names)
        self.assertEqual({"SSH_AUTH_SOCK", "TMPDIR", "XDG_RUNTIME_DIR", "INVOCATION_ID"} & names, set())
        (VAULT / "slow-start").unlink()
        self.assertEqual(launcher.wait(timeout=60), 0)
        [child] = self.seen()
        self.assertEqual({"SSH_AUTH_SOCK", "TMPDIR", "XDG_RUNTIME_DIR", "INVOCATION_ID"} & set(child["env"]), set())


if __name__ == "__main__":
    harness.main()
