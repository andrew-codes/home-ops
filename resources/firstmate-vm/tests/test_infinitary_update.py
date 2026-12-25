"""Checks src/deployment/files/infinitary-update, the nightly Infinitary update, and its timer.

The user's words: "automatically check for updates and install them, then restart
infinitary. This should be done daily at 11 pm ET." With them came: take only a checked
stable release, never downgrade, do nothing when there is no newer one, start the app again
even when the install fails, and make a failed update visible instead of silent.

Three rules hold in every case, so they are checked over every case up to a bound:

1. The update is asked for only while the app offers a newer stable version and nothing is under way.
2. A run succeeds only when the app's last answer says it runs the newest version.
3. The timer fires once a day, at 11 PM in New York, on clock-change days too.

Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import contextlib
import datetime
import http.server
import importlib.machinery
import importlib.util
import io
import itertools
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import threading
import unittest
import zoneinfo

import leftovers

leftovers.begin()

FILES = pathlib.Path(__file__).resolve().parent.parent / "src" / "deployment" / "files"
SCRIPT = FILES / "infinitary-update"
TIMER = FILES / "infinitary-update.timer"

OLD, NEW, ALPHA = "0.8.19", "0.8.20", "0.8.20-alpha.3"


def load():
    loader = importlib.machinery.SourceFileLoader("infinitary_update", str(SCRIPT))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("infinitary_update", loader))
    loader.exec_module(module)
    return module


def status(version, step, offered=None, problem=None):
    """One answer to inf:home-update:status, in the shape 0.8.19 gives."""
    return {"version": version, "channel": "stable", "offered": offered, "step": step,
            "waitingFor": [], "stops": {"tasks": [], "jobs": 0}, "problem": problem}


class OutOfTime(Exception):
    """The service's time limit: systemd ends a run that is still waiting."""


class ScriptedApp:
    """Answers the check and then each status question from a list. It is closed while the list says None."""

    silence = "Infinitary is not open"

    def __init__(self, check, statuses):
        self.check = check
        self.statuses = list(statuses)
        self.heard = []

    def start(self):
        pass

    def wait(self, seconds):
        if not self.statuses:
            raise OutOfTime

    def ask(self, request):
        if request == "inf:update:check":
            answer = self.check
        elif request == "inf:home-update:install":
            answer = {}
        else:
            if not self.statuses:
                raise OutOfTime
            answer = self.statuses.pop(0)
        self.heard.append((request, answer))
        return answer


class EveryOrderOfAnswersTests(unittest.TestCase):
    """Rules 1 and 2, over every check result and every three status answers that can follow it."""

    CHECKS = (
        None,
        {"currentVersion": OLD, "updateAvailable": False, "phase": "error", "problem": "no connection"},
        {"currentVersion": OLD, "updateAvailable": False},
        {"currentVersion": OLD, "updateAvailable": True},
    )
    # "warming-up" stands for a step a later version adds: the app documents the list as open.
    STEPS = ("current", "offered", "elsewhere", "failed", "downloading", "resuming", "warming-up")
    ANSWERS = (None, *itertools.starmap(status, itertools.product((OLD, NEW), STEPS, (None, NEW, ALPHA))))

    @classmethod
    def setUpClass(cls):
        cls.module = load()
        # Two silent looks in a row end an attempt, so three answers reach that ending too.
        cls.module.ANSWER_LIMIT = cls.module.POLL

    def runs(self):
        for check in self.CHECKS:
            for answers in itertools.product(self.ANSWERS, repeat=3):
                app = ScriptedApp(check, answers)
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    try:
                        ended = self.module.run(app)
                    except (self.module.UpdateFailed, self.module.UpdateRefused, OutOfTime):
                        ended = None
                yield app.heard, ended

    def test_both_rules_hold_in_every_order(self):
        installs = successes = 0
        for heard, ended in self.runs():
            asked = False
            for (request, _), (_, before) in zip(heard[1:], heard):
                if request != "inf:home-update:install":
                    continue
                installs += 1
                asked = True
                self.assertEqual(before["offered"], NEW, heard)
                self.assertIn(before["step"], ("offered", "failed"), heard)
            if ended is None:
                continue
            successes += 1
            request, last = heard[-1]
            if request == "inf:update:check":
                self.assertEqual((last["updateAvailable"], last.get("phase")), (False, None), heard)
                self.assertEqual(ended, OLD, heard)
            else:
                self.assertTrue(last["step"] == "current" or (asked and last["version"] == NEW), heard)
                self.assertEqual(ended, last["version"], heard)
        # Both rules are empty unless the orders tried do reach them.
        self.assertGreater(installs, 1000)
        self.assertGreater(successes, 1000)

    def test_an_update_put_off_by_a_person_is_not_asked_for_again(self):
        app = ScriptedApp(self.CHECKS[3], [
            status(OLD, "offered", NEW), status(OLD, "saving", NEW), status(OLD, "offered", NEW), status(OLD, "offered", NEW),
        ])
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(self.module.UpdateRefused):
            self.module.run(app)
        self.assertEqual([request for request, _ in app.heard].count("inf:home-update:install"), 1)

    def test_a_failed_install_is_tried_three_times_and_says_why(self):
        # Another package job holding apt's lock is the failure the retries are for.
        failed = status(OLD, "failed", NEW, "dpkg is locked")
        app = ScriptedApp(self.CHECKS[3], [status(OLD, "offered", NEW), *[failed] * 8])
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(self.module.UpdateFailed, "dpkg is locked"):
                self.module.run(app)
        self.assertEqual([request for request, _ in app.heard].count("inf:home-update:install"), 3)


AXI = """#!/bin/sh
echo "infinitary-axi $*" >> "$CALLS"
cat "$ANSWERS/$2"
"""
SYSTEMCTL = """#!/bin/sh
echo "systemctl $* at $XDG_RUNTIME_DIR" >> "$CALLS"
"""
# Every value systemd.exec(5) documents for $SERVICE_RESULT.
SERVICE_RESULTS = ("success", "protocol", "timeout", "exit-code", "signal", "core-dump", "watchdog", "exec-condition",
                   "oom-kill", "start-limit-hit", "resources")


class CommandTests(unittest.TestCase):
    """The program itself, as the service runs it, against stand-in commands and a real HTTP endpoint."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = pathlib.Path(directory.name)
        for name, text in (("infinitary-axi", AXI), ("systemctl", SYSTEMCTL)):
            (self.root / name).write_text(text)
            (self.root / name).chmod(0o755)
        self.calls = self.root / "calls"
        self.env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", CALLS=str(self.calls), ANSWERS=str(self.root))
        # A system service starts without it, while a login that runs these tests has it.
        self.env.pop("XDG_RUNTIME_DIR", None)
        self.start = f"systemctl --user start app.service at /run/user/{os.getuid()}"

    def answer(self, request, value):
        (self.root / request).write_text(json.dumps({"channel": request, "value": value}))

    def call(self, *arguments, **env):
        return subprocess.run([str(SCRIPT), *arguments], env={**self.env, **env}, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)

    def test_a_night_with_nothing_newer_starts_a_stopped_app_and_asks_for_nothing_else(self):
        self.answer("inf:update:check", {"currentVersion": OLD, "updateAvailable": False})
        result = self.call("run", "--service", "app.service")
        self.assertEqual((result.returncode, result.stdout), (0, "Infinitary runs 0.8.19, and no newer stable version is out\n"), result.stderr)
        self.assertEqual(self.calls.read_text().splitlines(), [self.start, "infinitary-axi api inf:update:check --json"])

    def test_an_app_that_cannot_update_by_itself_fails_the_run_with_its_own_reason(self):
        self.answer("inf:update:check", {"currentVersion": OLD, "updateAvailable": True})
        self.answer("inf:home-update:status", status(OLD, "elsewhere", None, "Its installer asks for a password."))
        result = self.call("run", "--service", "app.service")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Its installer asks for a password.", result.stderr)

    def test_every_ending_leaves_the_app_started_and_only_success_is_pushed_as_one(self):
        pushed = []

        class Receiver(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                pushed.append((self.path, self.rfile.read(int(self.headers["content-length"])).decode()))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Receiver)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/api/v1/import/prometheus"
        for ending in SERVICE_RESULTS:
            with self.subTest(ending):
                pushed.clear()
                self.calls.write_text("")
                result = self.call("finish", "--service", "app.service", "--push", url, "--host", "firstmate", SERVICE_RESULT=ending)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.calls.read_text().splitlines(), [self.start])
                [(path, body)] = pushed
                self.assertEqual(path, "/api/v1/import/prometheus")
                self.assertRegex(body, r'\Ainfinitary_update_success\{host="firstmate"\} %d\n'
                                       r'infinitary_update_last_run_timestamp_seconds\{host="firstmate"\} \d{10}\n\Z'
                                       % (ending == "success"))


@unittest.skipUnless(shutil.which("systemd-analyze"), "systemd-analyze is not installed")
class TimerTests(unittest.TestCase):
    def test_it_fires_once_a_day_at_11_pm_in_new_york_across_clock_changes(self):
        [calendar] = re.findall(r"(?m)^OnCalendar=(.+)$", TIMER.read_text())
        new_york = zoneinfo.ZoneInfo("America/New_York")
        for zone in ("UTC", "America/New_York"):
            with self.subTest(machine_zone=zone):
                out = subprocess.run(
                    ["systemd-analyze", "calendar", "--iterations=400", "--base-time=2026-12-15 12:00:00 UTC", calendar],
                    check=True, capture_output=True, text=True, env=dict(os.environ, TZ=zone, LC_ALL="C"), stdin=subprocess.DEVNULL).stdout
                # On a machine in UTC the list is in UTC alone; elsewhere each run also has a UTC line.
                utc = re.findall(r"\w{3} (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC", out)
                runs = [
                    datetime.datetime.strptime(text, "%Y-%m-%d %H:%M:%S").replace(tzinfo=datetime.timezone.utc).astimezone(new_york)
                    for text in utc
                ]
                first = datetime.date(2026, 12, 15)
                self.assertEqual(
                    [(run.date(), run.time()) for run in runs],
                    [(first + datetime.timedelta(days=day), datetime.time(23)) for day in range(400)],
                )


if __name__ == "__main__":
    unittest.main()
