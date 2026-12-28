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
import subprocess
import threading
import time

harness = SourceFileLoader("harness", str(Path(__file__).with_name("home-ops-jobs-container.py"))).load_module()
Harness, FIXTURE, REPO, SEEN, VAULT, CLOCK, NOON, running = (
    getattr(harness, name) for name in ("Harness", "FIXTURE", "REPO", "SEEN", "VAULT", "CLOCK", "NOON", "running"))

UNIT = "home-ops-changing-job.service"
SYSTEMD = {"PATH": "/usr/bin:/bin", "XDG_RUNTIME_DIR": "/run/user/%d" % os.getuid()}
LOGIN = {"sshKeys": ["op://home-ops/mac-mini-firstmate-ssh/private key?ssh-format=openssh"]}
# The limit of the job whose watcher is lost, and the time by which the launcher counts on systemd having ended it all.
# That count keeps a job clear of the update, so what systemd really does has to stay within it.
LIMIT = 3
LONGEST = SourceFileLoader("launcher", "/source/bin/with-home-ops-secrets").load_module().longest_run(
    {"timeoutSeconds": LIMIT})

# Moves the clock on while the job's key loads, as a slow preparation would.
SSH_ADD = r'''#!/usr/bin/python3 -I
import json, os, sys
later = json.load(open("/fixture/vault/behaviour.json")).get("prepared_at")
if sys.argv[1:] == ["-"] and later:
    open("/fixture/vault/clock", "w").write(str(later))
os.execv("/usr/bin/ssh-add.real", ["ssh-add"] + sys.argv[1:])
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
        shutil.move("/usr/bin/ssh-add", "/usr/bin/ssh-add.real")
        Path("/usr/bin/ssh-add").write_text(SSH_ADD)
        os.chmod("/usr/bin/ssh-add", 0o755)

    def tearDown(self):
        subprocess.run(["systemctl", "--user", "stop", UNIT], env=SYSTEMD, stderr=subprocess.DEVNULL)
        # A killed launcher or `--run` leaves its folder behind.
        for left in Path("/tmp").glob("hop*"):
            shutil.rmtree(left, ignore_errors=True)

    def start(self, job, receipt="first", **behaviour):
        """A run of `job` whose job has started, or is stopped at the vault with `hold`."""
        (VAULT / "behaviour.json").write_text(json.dumps(behaviour))
        before = set(SEEN.iterdir())
        command, env = self.command(job, *self.inputs(job))
        command[command.index("--receipt") + 1] = str(FIXTURE / "out" / receipt)
        launcher = subprocess.Popen(command, cwd=REPO, env=env)

        def end():
            if launcher.poll() is None:
                launcher.send_signal(signal.SIGCONT)
                launcher.kill()
                launcher.wait()
        self.addCleanup(end)
        if not (VAULT / "hold").exists():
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

    # Both runs have passed the check before the vault, so only the unit's name is left to keep them apart.
    def test_requested_two_changing_jobs_started_together_do_not_both_run(self):
        for attempt in range(5):
            with self.subTest(attempt=attempt):
                self.reset()
                (VAULT / "hold").touch()
                # Each lasts longer than the other takes to be refused.
                runs = [self.start(job, job, sleep=3) for job in ("stand-in:change", "mac-mini:deploy-crew-tools")]
                self.wait_for(lambda: len(self.calls()) == 2)
                (VAULT / "hold").unlink()
                codes = sorted(run.wait(timeout=60) for run in runs)
                stages = sorted(self.receipt(job)["STAGE"] for job in ("stand-in:change", "mac-mini:deploy-crew-tools"))
                self.assertEqual((codes, stages), ([0, 1], ["BUSY", "OK"]))
                self.assertEqual(len(self.seen()), 1)

    def watcher_lost(self, watcher, how, freed=LONGEST):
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
        self.assertGreater(refused, 0)
        # "Runs at a time": what the second job itself saw when it started.
        self.assertEqual(self.child(set(SEEN.iterdir()) - {self.newest()})["earlier"], [])
        self.assertNotIn(below["run"], running())
        watching.join(10)
        self.assertLess(ended[0], LONGEST)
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

    # It holds the unit's name until the launcher kills it: 30 seconds after the unit's own end the launcher asks it to
    # stop, and waits for that 25 and then 8 seconds more.
    def test_requested_the_rules_hold_when_systemd_run_is_frozen(self):
        self.watcher_lost("systemd-run", signal.SIGSTOP, freed=LONGEST + 30 + 25 + 8)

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
        began = time.monotonic()
        first = self.start("stand-in:brief", sleep=600, escape=True)
        self.assertEqual(first.wait(timeout=LONGEST), 1)
        self.assertGreaterEqual(time.monotonic() - began, LIMIT)
        self.assertEqual(self.receipt("first")["STAGE"], "TIMEOUT")
        self.assertEqual({first.job["pid"], first.job["left"]} & set(running()), set())
        self.assertNoAgent()

    # The Mac mini's deploy may run for 30 minutes, and the unit's end takes up to 100 seconds more.
    def test_requested_no_changing_job_starts_that_may_run_into_the_update(self):
        half = 10 * 3600 + 28 * 60
        for after_noon, stage in ((half + 19, "OK"), (half + 20, "UPDATE_WINDOW"), (11 * 3600, "UPDATE_WINDOW"),
                                  (12 * 3600 - 1, "UPDATE_WINDOW"), (12 * 3600, "OK")):
            with self.subTest(after_noon=after_noon):
                self.reset()
                CLOCK.write_text(str(NOON + after_noon))
                ran = stage == "OK"
                self.assertEqual(self.second("mac-mini:deploy-crew-tools"), (0 if ran else 1, stage, ran, ran))
        # This job may run for one minute. The clock passes its last safe start while its key loads.
        for prepared, stage in ((11 * 3600 - 161, "OK"), (11 * 3600 - 160, "UPDATE_WINDOW")):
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

    # A standing rule of this repository: "crew ssh never uses a key from the 1Password app", whose agent a desktop
    # session's systemd names. A unit starts with the manager's variables.
    def test_requested_a_changing_job_is_handed_nothing_of_the_systemd_managers_environment(self):
        for job in ("mac-mini:deploy-crew-tools", "stand-in:no-login"):
            with self.subTest(job=job):
                self.assertEqual(self.second(job), self.RAN)
        with_login, without = self.seen()
        self.assertRegex(with_login["env"]["SSH_AUTH_SOCK"], r"^/tmp/hop-\w+/agent\.sock$")
        self.assertEqual({"SSH_AUTH_SOCK", "TMPDIR"} & set(without["env"]), set())


if __name__ == "__main__":
    harness.main()
