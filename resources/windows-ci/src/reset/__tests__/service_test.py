"""The reset service as the node runs it: reset.py as its own process.

Proxmox's and nftables' commands are stand-in programs on PATH, GitHub is a stand-in
HTTP server that checks the App's signature with a disposable key, and Windows is real
PowerShell running the real handover and guest.ps1 on stand-ins for Windows' commands.

The plan the user approved: each job gets a clean machine; the service gets "a
single-use runner configuration from GitHub with the existing runner App (... token
limited to control4-drivers)", passes it "over the guest agent's stdin, watches GitHub
until the job ends or a time limit passes, and rolls back again"; and "no log holds the
key, a token or a configuration".
"""

import base64
import http.server
import json
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = pathlib.Path(__file__).resolve().parent
RESET = HERE.parent / "files" / "reset.py"
GUEST = HERE.parents[1] / "deployment" / "files" / "guest.ps1"
STAND_INS = HERE.parents[1] / "test-support" / "windows.ps1"

TOKEN = "stand-in-installation-token-5f1c"
JIT = base64.b64encode(b"stand-in single use runner configuration 9ab3").decode()
SNAPSHOT = "clean-20261201000000"

NODE_STAND_IN = f"""#!{sys.executable}
import fcntl, json, os, pathlib, subprocess, sys
root = pathlib.Path(os.environ["NODE_ROOT"])
tool, args = os.path.basename(sys.argv[0]), sys.argv[1:]
lock = open(root / "lock", "w")
fcntl.flock(lock, fcntl.LOCK_EX)
state = json.loads((root / "vm.json").read_text())
with open(root / "commands", "a") as log:
    log.write(" ".join([tool] + args) + "\\n")
def save():
    (root / "vm.json").write_text(json.dumps(state))
    pid = root / "30400.pid"
    if state["running"]:
        pid.write_text(str(state["boots"]))
    else:
        pid.unlink(missing_ok=True)
if any(" ".join([tool] + args).startswith(f) for f in state["fail"]):
    sys.exit("stand-in failure")
if tool == "systemctl":
    sys.exit(0 if args[0] != "is-active" else 3)
if tool == "bridge":
    if "show" in args:
        print(json.dumps([{{"learning": state["learning"]}}]))
    elif args[:2] == ["link", "set"]:
        state["learning"] = False
        save()
    sys.exit(0 if state["running"] else 1)
if tool == "nft":
    if args[0] == "-f":
        state["filter"] = True
        save()
    sys.exit(0 if state["filter"] else 1)
if tool == "pvesh":
    if args[1].endswith("/snapshot"):
        print(json.dumps([{{"name": "clean-20261101000000", "snaptime": 1}},
                          {{"name": "{SNAPSHOT}", "snaptime": 1796083200}}, {{"name": "current"}}]))
    else:
        print(json.dumps({{"status": "running" if state["running"] else "stopped"}}))
    sys.exit(0)
if args[0] == "stop":
    state["running"] = False
elif args[0] == "rollback":
    state["running"] = False
    state["disk"] = args[2]
elif args[0] == "start":
    state["running"] = True
    state["boots"] += 1
    state["learning"] = True
    disk = pathlib.Path(state["runner_root"])
    (disk / ".runner").unlink(missing_ok=True)
    if state.get("used_disk"):
        (disk / ".runner").write_text("")
elif args[:2] == ["guest", "cmd"]:
    sys.exit(0 if state["running"] else 1)
elif args[:2] == ["guest", "exec"]:
    command = args[args.index("--") + 1:]
    done = subprocess.run(["pwsh"] + command[1:], input=sys.stdin.read(), capture_output=True, text=True)
    state["handovers"] += done.returncode == 0
    print(json.dumps({{"exitcode": done.returncode, "exited": 1, "out-data": done.stdout, "err-data": done.stderr}}))
save()
"""


class GitHub(http.server.ThreadingHTTPServer):
    """Runner registration as GitHub answers it, and what was asked."""

    def __init__(self, root: pathlib.Path):
        super().__init__(("127.0.0.1", 0), Handler)
        self.root = root
        self.requests: list[tuple[str, str, dict | None]] = []
        self.polls: dict[int, int] = {}
        self.runners = 0
        self.job_ends = threading.Event()
        self.job_ends.set()
        self.broken = False
        self.pushed: list[str] = []


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self, status, body=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def signed(self, jwt: str) -> dict:
        head, claims, signature = jwt.split(".")
        pad = lambda text: base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
        (self.server.root / "signature").write_bytes(pad(signature))
        subprocess.run(
            ["openssl", "dgst", "-sha256", "-verify", self.server.root / "public.pem",
             "-signature", self.server.root / "signature"],
            input=f"{head}.{claims}".encode(), check=True, capture_output=True,
        )
        return json.loads(pad(claims))

    def handle_one(self):
        server = self.server
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        if self.path == "/write":
            server.pushed.append(body.decode())
            return self.answer(204)
        body = json.loads(body) if body else None
        bearer = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
        server.requests.append((self.command, self.path, body))
        if server.broken:
            # An error that repeats the caller's own secrets back must not reach a log.
            return self.answer(500, {"message": f"{bearer} {JIT} {TOKEN}"})
        if self.path == "/app/installations/77/access_tokens":
            claims = self.signed(bearer)
            if claims["iss"] != "4242" or not 0 < claims["exp"] - time.time() <= 600:
                return self.answer(401)
            return self.answer(201, {"token": TOKEN})
        if bearer != TOKEN:
            return self.answer(401)
        prefix = "/repos/andrew-codes/control4-drivers/actions/runners"
        if self.path == f"{prefix}?per_page=100":
            return self.answer(200, {"runners": [{"id": 900, "name": "windows-ci-left-over"},
                                                 {"id": 901, "name": "k8s-ci-runner"}]})
        if self.path == f"{prefix}/generate-jitconfig":
            server.runners += 1
            return self.answer(201, {"runner": {"id": server.runners}, "encoded_jit_config": JIT})
        number = int(self.path.rsplit("/", 1)[1])
        if self.command == "DELETE":
            return self.answer(204)
        handed = json.loads((server.root / "vm.json").read_text())["handovers"]
        if handed < number:
            return self.answer(200, {"status": "offline", "busy": False})
        server.polls[number] = server.polls.get(number, 0) + 1
        if server.polls[number] < 3 or not server.job_ends.is_set():
            return self.answer(200, {"status": "online", "busy": server.polls[number] > 1})
        return self.answer(404)

    do_GET = do_POST = do_DELETE = handle_one


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = root = pathlib.Path(self.temp.name)
        (root / "bin").mkdir()
        for tool in ("qm", "pvesh", "nft", "bridge", "systemctl"):
            (root / "bin" / tool).write_text(NODE_STAND_IN)
            (root / "bin" / tool).chmod(0o755)
        (root / "state").mkdir()
        # These job and maintenance journeys start after the isolation probe passes.
        (root / "state" / "released").touch()
        # Run from the test's folder, so that the next run finds a service a killed one left.
        (root / "reset.py").symlink_to(RESET)
        runner = root / "runner"
        runner.mkdir()
        # The runner: it keeps what it was started with, where the test can read it.
        (runner / "run.cmd").write_text(
            f'#!/bin/sh\nprintf %s "$ACTIONS_RUNNER_INPUT_JITCONFIG" >> "{root}/runner-got"\n'
        )
        (runner / "run.cmd").chmod(0o755)
        (root / "windows.json").write_text("{}")
        (root / "state.json").write_text(json.dumps({"users": ["c4-runner"]}))
        self.vm(running=False, disk="used", boots=0, handovers=0, filter=False, learning=True, fail=[])
        subprocess.run(["openssl", "genrsa", "-out", root / "key.pem", "2048"], check=True, capture_output=True)
        subprocess.run(["openssl", "rsa", "-in", root / "key.pem", "-pubout", "-out", root / "public.pem"],
                       check=True, capture_output=True)
        self.github = GitHub(root)
        threading.Thread(target=self.github.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{self.github.server_address[1]}"
        self.url = url
        (root / "config.json").write_text(json.dumps({
            "vmid": 30400, "node": "node-b", "vm_mac": "02:00:00:00:00:20", "snapshot_prefix": "clean-", "app_id": "4242",
            "installation_id": "77", "key_file": str(root / "key.pem"), "api_url": url,
            "repository": "andrew-codes/control4-drivers",
            "labels": ["self-hosted", "Windows", "X64", "control4-drivers-windows"],
            "runner_root": str(runner), "runner_user": "c4-runner",
            "guest_scripts": [str(STAND_INS), str(GUEST)], "filter_file": str(root / "filter.conf"),
            "state_dir": str(root / "state"), "qemu_run_dir": str(root),
            "lock_file": str(root / "service.lock"),
            "limits": {"poll": 0.05, "agent": 30, "online": 30, "offline": 30, "job": 60, "idle": 120,
                       "retry_first": 0.2, "retry_max": 0.4},
        }))
        self.env = {
            **os.environ,
            "PATH": f"{root / 'bin'}:{os.environ['PATH']}",
            "NODE_ROOT": str(root),
            "STUB_ROOT": str(root),
            "WINDOWS_CI_RESET_CONFIG": str(root / "config.json"),
            "no_proxy": "*",
        }
        self.printed: list[str] = []
        self.service = None

    def tearDown(self):
        if self.service and self.service.poll() is None:
            self.service.kill()
            self.service.communicate()
        self.github.shutdown()
        self.github.server_close()
        self.temp.cleanup()

    def vm(self, **changes):
        path = self.root / "vm.json"
        state = json.loads(path.read_text()) if path.exists() else {"runner_root": str(self.root / "runner")}
        path.write_text(json.dumps({**state, **changes}))

    def state(self) -> dict:
        return json.loads((self.root / "vm.json").read_text())

    def reset(self, *args, timeout=60) -> int:
        done = subprocess.run([sys.executable, "-B", self.root / "reset.py", *args], env=self.env, capture_output=True,
                              text=True, timeout=timeout)
        self.printed.append(done.stdout + done.stderr)
        return done.returncode

    def start(self):
        self.log = open(self.root / "journal", "a")
        self.addCleanup(self.log.close)
        self.service = subprocess.Popen([sys.executable, "-B", self.root / "reset.py", "run"], env=self.env,
                                        stdout=self.log, stderr=subprocess.STDOUT)

    def journal(self) -> str:
        return (self.root / "journal").read_text()

    def commands(self) -> list[str]:
        return (self.root / "commands").read_text().splitlines()

    def until(self, holds, what: str, seconds: float = 60):
        end = time.monotonic() + seconds
        while not holds():
            if time.monotonic() > end:
                self.fail(f"never saw {what}:\n{self.journal()}")
            time.sleep(0.05)

    def stop(self):
        self.service.send_signal(signal.SIGTERM)
        self.assertEqual(self.service.wait(timeout=30), 0)

    def assert_no_secrets(self):
        """In everything printed, every command line, and every file the service keeps."""
        kept = [self.journal(), *self.printed, (self.root / "commands").read_text(), *self.github.pushed]
        kept += [path.read_text() for path in (self.root / "state").iterdir()]
        key = (self.root / "key.pem").read_text().splitlines()[1:-1]
        for text in kept:
            for secret in (JIT, TOKEN, *key):
                self.assertNotIn(secret, text)

    def test_each_job_gets_a_machine_rolled_back_to_the_newest_clean_snapshot(self):
        self.start()
        self.until(lambda: self.journal().count("finished its job") >= 2, "two jobs")
        self.stop()

        # Each new port stops learning before Windows is given anything.
        handed = [i for i, c in enumerate(self.commands()) if c.startswith("qm guest exec")]
        started = [i for i, c in enumerate(self.commands()) if c.startswith("qm start")]
        for start, hand in zip(started, handed):
            self.assertIn("bridge link set dev tap30400i0 learning off", self.commands()[start:hand])
        changes = [c for c in self.commands() if c.split()[:2] in (
            ["qm", "rollback"], ["qm", "start"], ["qm", "stop"]) or c.startswith("qm guest exec")]
        first = [c.split(" --")[0] for c in changes[:6]]
        self.assertEqual(first, [
            f"qm rollback 30400 {SNAPSHOT}", "qm start 30400", "qm guest exec 30400",
            "qm stop 30400", f"qm rollback 30400 {SNAPSHOT}", "qm start 30400",
        ])
        # Windows started the runner with exactly what GitHub issued, once a job, and kept no file.
        self.assertTrue((self.root / "runner-got").read_text().startswith(JIT * 2))
        self.assertFalse((self.root / "runner" / ".jitconfig").exists())
        self.assertIn("Register-ScheduledTask windows-ci-job WINDOWS-CI\\c4-runner Limited",
                      (self.root / "calls").read_text())
        token = next(body for _, path, body in self.github.requests if path.endswith("/access_tokens"))
        self.assertEqual(token, {"repositories": ["control4-drivers"], "permissions": {"administration": "write"}})
        registered = next(body for _, path, body in self.github.requests if path.endswith("generate-jitconfig"))
        self.assertEqual(registered["labels"], ["self-hosted", "Windows", "X64", "control4-drivers-windows"])
        # Its own left-over registration goes; the other cluster's runner stays.
        deleted = {path.rsplit("/", 1)[1] for method, path, _ in self.github.requests if method == "DELETE"}
        self.assertIn("900", deleted)
        self.assertNotIn("901", deleted)
        self.assert_no_secrets()

    def test_a_hold_waits_for_the_running_job_and_leaves_the_vm_rolled_back(self):
        self.github.job_ends.clear()
        self.start()
        self.until(lambda: "took a job" in self.journal(), "a job")
        holding = subprocess.Popen([sys.executable, "-B", self.root / "reset.py", "hold"], env=self.env,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        time.sleep(0.5)
        self.assertIsNone(holding.poll(), "the hold did not wait for the job")
        self.assertTrue(self.state()["running"])
        self.github.job_ends.set()
        self.printed.append("".join(holding.communicate(timeout=60)))

        self.assertEqual(holding.returncode, 0)
        self.assertEqual(self.service.wait(timeout=30), 0)
        self.assertFalse(self.state()["running"])
        self.assertEqual([c for c in self.commands() if c.startswith("qm ")][-1], f"qm rollback 30400 {SNAPSHOT}")
        # Held, the service touches nothing until it is released.
        before = self.commands()
        self.assertEqual(self.reset("run"), 0)
        self.assertEqual(self.commands(), before)
        self.assertEqual(self.reset("release"), 0)
        self.assertEqual(self.commands()[-1], "systemctl start --no-block windows-ci-reset.service")
        self.assert_no_secrets()

    # The user's choice for a failed probe: stop jobs when Windows reached something it
    # should not. No run's end may give such a machine a job.
    def test_a_probes_hold_outlasts_a_resume_and_ends_with_a_release(self):
        self.assertEqual(self.reset("keep"), 0)
        self.assertEqual(self.reset("resume"), 0)
        self.assertEqual(self.reset("run"), 0)
        self.assertFalse((self.root / "commands").exists(), "the held service touched the node")
        self.assertEqual(self.reset("report", f"{self.url}/write"), 0)
        self.assertRegex(self.github.pushed[0], r"windows_ci_reset_held\{[^}]*\} 1\n")

        self.assertEqual(self.reset("release"), 0)
        self.assertEqual(self.commands()[-1], "systemctl start --no-block windows-ci-reset.service")
        self.start()
        self.until(lambda: "finished its job" in self.journal(), "a job")
        self.stop()
        self.assert_no_secrets()

    def test_a_disk_that_has_run_a_runner_gets_none(self):
        self.vm(used_disk=True)
        self.start()
        self.until(lambda: "did not start in Windows" in self.journal(), "the refusal")
        self.stop()

        self.assertIn("stage=start-runner; error=", self.journal())
        self.assertFalse((self.root / "runner-got").exists())
        self.assert_no_secrets()

    def test_failures_are_counted_reported_and_leave_the_vm_off(self):
        self.vm(fail=["qm rollback"])
        self.start()
        self.until(lambda: self.journal().count("The rollback step failed") >= 2, "two failed resets")
        self.assertEqual(self.reset("report", f"{self.url}/write"), 0)
        readings = dict(line.rsplit(" ", 1) for line in self.github.pushed[0].splitlines())
        series = {name.split("{")[0].removeprefix("windows_ci_reset_"): value for name, value in readings.items()}
        self.assertGreaterEqual(int(series["consecutive_failures"]), 2)
        self.assertEqual(series["held"], "0")
        self.assertEqual(series["service_active"], "0")
        self.assertEqual(series["clean_snapshot_timestamp_seconds"], "1796083200")
        self.assertLess(time.time() - int(series["last_failure_timestamp_seconds"]), 60)
        self.assertEqual(list(series)[-1], "push_timestamp_seconds")
        self.assertNotIn("qm start 30400", self.commands())

        # The fault goes; the next job runs and the count returns to zero.
        self.vm(fail=[])
        self.until(lambda: "finished its job" in self.journal(), "a job")
        self.stop()
        self.assertEqual(json.loads((self.root / "state" / "state.json").read_text())["failures"], 0)
        self.assert_no_secrets()

    def test_an_error_from_github_leaves_no_secret_behind(self):
        self.github.job_ends.clear()
        self.start()
        self.until(lambda: "took a job" in self.journal(), "a job")
        self.github.broken = True
        self.until(lambda: "GitHub answered 500" in self.journal(), "the error")
        self.stop()

        self.assert_no_secrets()


if __name__ == "__main__":
    unittest.main()
