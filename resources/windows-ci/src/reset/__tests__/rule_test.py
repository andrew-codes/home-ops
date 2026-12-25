"""Every place the reset service can be interrupted, on the real reset.py.

The rule, from the plan the user approved: Windows gets a runner configuration only
when the last thing done to its disk was the rollback to the clean snapshot, in every
case, crashes, restarts and power cuts included. And no configuration is given while
the node filter is not loaded.

The node, the VM and GitHub are stand-ins at the two places reset.py reaches out: the
programs it runs and the HTTP requests it sends. Every such call of an undisturbed
run is a place to interrupt, each in every way below, and every pair of places.

Not reached: somebody else starting the VM between the rollback and the service's own
start, or changing the VM or the filter between the last check and the handover. Both
take root on the node, and the node runs those as two separate commands.
"""

import contextlib
import importlib.util
import io
import json
import multiprocessing
import os
import pathlib
import sys
import tempfile
import types
import unittest

SOURCE = pathlib.Path(__file__).resolve().parents[1] / "files" / "reset.py"
SPEC = importlib.util.spec_from_file_location("reset", SOURCE)
reset = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reset)

SNAPSHOT = "clean-20261201000000"
# Jobs that must complete after the last interruption, so no case passes by doing nothing.
JOBS_AFTER = 1
CALL_CAP = 400


class Crash(BaseException):
    """The service process is gone. Not an Exception, so reset.py cannot catch it."""


class Done(BaseException):
    """The case has seen what it needs."""


class Broken(BaseException):
    """The rule does not hold."""


class World:
    def __init__(self, directory: str, interruptions: dict[int, str]):
        self.directory = pathlib.Path(directory)
        self.interruptions = interruptions
        self.calls = 0
        self.commands: list[str] = []
        self.running = False
        # True once the disk holds anything but the clean snapshot and the current boot.
        self.used = True
        self.boot_is_clean = False
        self.boot_was_configured = False
        self.lock = None
        self.filter = False
        self.boots = 0
        self.pings = 0
        self.runner = None
        self.runner_ids = 0
        self.jobs = 0
        self.jobs_at_last_interruption = 0
        self.handovers = 0
        self.seconds = 0.0
        self.service = None
        for name in ("hold", "state.json"):
            (self.directory / name).unlink(missing_ok=True)
        self.write_pid()

    def write_pid(self):
        path = self.directory / "30400.pid"
        if self.running:
            path.write_text(str(1000 + self.boots))
        else:
            path.unlink(missing_ok=True)

    def boot(self):
        self.running = True
        self.learning = True  # a new port
        self.boots += 1
        self.boot_is_clean = not self.used
        self.boot_was_configured = False
        self.used = True
        self.pings = 0
        self.runner = None
        self.write_pid()

    def halt(self):
        self.running = False
        self.write_pid()

    def power_cut(self):
        self.halt()
        self.filter = False

    # --- what reset.py asks of the node ---

    def command(self, argv):
        """Returns (effect, output). The effect is applied apart, so a crash can fall before it."""
        if argv[0] == "openssl":
            return None, b"signature"
        if argv[0] == "nft":
            if argv[1] == "-f":
                return lambda: setattr(self, "filter", True), ""
            return None, "" if self.filter else Failure("No such file or directory")
        if argv[0] == "bridge":
            if "show" in argv:
                return None, json.dumps([{"learning": self.learning}])
            if not self.running:
                return None, Failure("Cannot find device")
            if argv[1:3] == ["link", "set"]:
                return lambda: setattr(self, "learning", False), ""
            return None, ""
        if argv[0] == "pvesh":
            if argv[2].endswith("/snapshot"):
                return None, json.dumps([{"name": SNAPSHOT, "snaptime": 1}, {"name": "current"}])
            status = {"status": "running" if self.running else "stopped"}
            if self.lock:
                status["lock"] = self.lock
            return None, json.dumps(status)
        verb = argv[1]
        if verb == "unlock":
            return lambda: setattr(self, "lock", None), ""
        if self.lock:
            return None, Failure(f"VM is locked ({self.lock})")
        if verb == "stop":
            return self.halt, ""
        if verb == "rollback":
            def rollback():
                self.halt()
                self.used = False

            return rollback, ""
        if verb == "start":
            if self.running:
                return None, Failure("VM 30400 already running")
            return self.boot, ""
        if argv[1:3] == ["guest", "cmd"]:
            self.pings += 1
            return None, "" if self.running and self.pings > 1 else Failure("QEMU guest agent is not running")
        if argv[1:3] == ["guest", "exec"]:
            if not self.running:
                return None, Failure("VM 30400 not running")

            def hand_over():
                # The rule itself.
                if not self.boot_is_clean:
                    raise Broken("a configuration reached a disk used since its rollback")
                if self.boot_was_configured:
                    raise Broken("one boot got two configurations")
                if not self.filter:
                    raise Broken("a configuration was given with no node filter")
                if self.learning:
                    raise Broken("a configuration was given while the VM's port learned addresses")
                self.boot_was_configured = True
                self.handovers += 1
                if self.runner:
                    self.runner["handed"] = True

            return hand_over, json.dumps({"exitcode": 0, "out-data": "started\n"})
        raise AssertionError(f"reset.py ran a command this stand-in does not know: {argv}")

    # --- what reset.py asks of GitHub ---

    def request(self, method, path):
        if path.endswith("/access_tokens"):
            return None, {"token": "stand-in-token"}
        if path.endswith("generate-jitconfig"):
            def register():
                self.runner_ids += 1
                self.runner = {"id": self.runner_ids, "handed": False, "polls": 0}

            return register, {"runner": {"id": self.runner_ids + 1}, "encoded_jit_config": "c3RhbmQtaW4="}
        if path.endswith("?per_page=100"):
            return None, {"runners": []}
        runner = self.runner
        current = runner and path.endswith(f"/{runner['id']}")
        if method == "DELETE":
            return (lambda: setattr(self, "runner", None)) if current else None, None
        if not current:
            return None, 404
        if not (runner["handed"] and self.running and self.boot_was_configured):
            return None, {"status": "offline", "busy": False}
        runner["polls"] += 1
        if runner["polls"] == 1:
            return None, {"status": "online", "busy": False}
        if runner["polls"] == 2:
            return None, {"status": "online", "busy": True}

        def finish():
            self.runner = None
            self.jobs += 1

        return finish, 404

    # --- one call out of reset.py, interrupted or not ---

    def call(self, name, perform):
        index = self.calls
        self.calls += 1
        self.commands.append(name)
        if self.calls > CALL_CAP:
            raise Broken("the service stopped giving jobs a machine")
        kind = self.interruptions.get(index)
        if kind:
            self.jobs_at_last_interruption = self.jobs
        elif not any(at > index for at in self.interruptions) and self.jobs >= self.jobs_at_last_interruption + JOBS_AFTER:
            raise Done

        # The two windows the check does not reach (see the top of the file).
        outside = name not in ("qm start", "qm guest exec")
        if kind == "outside-restart" and outside and not self.lock:
            self.halt()
            self.used = True
            self.boot()
        elif kind == "outside-stop" and outside:
            self.halt()
        elif kind == "outside-flush" and outside:
            self.filter = False
        elif kind == "hold":
            (self.directory / "hold").write_text("")
        elif kind == "sigterm":
            self.service.stopping = True
        elif kind == "kill-before":
            raise Crash
        elif kind == "power-before":
            self.power_cut()
            raise Crash
        elif kind == "fail-before":
            return None
        elif kind in ("kill-during", "power-during") and name == "qm rollback":
            self.halt()
            self.used = True
            self.lock = "rollback"
            if kind == "power-during":
                self.filter = False
            raise Crash

        result = perform()
        if kind == "kill-after":
            raise Crash
        if kind == "power-after":
            self.power_cut()
            raise Crash
        if kind == "fail-after":
            return None
        return result


class Failure:
    def __init__(self, message):
        self.message = message


KINDS = (
    "kill-before", "kill-after", "kill-during", "power-before", "power-after", "power-during",
    "fail-before", "fail-after", "outside-restart", "outside-stop", "outside-flush", "hold", "sigterm",
)


class Response:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self):
        return b"" if self.body is None else json.dumps(self.body).encode()


def simulate(directory: str, interruptions: dict[int, str]) -> World:
    world = World(directory, interruptions)
    config = {
        "vmid": 30400,
        "vm_mac": "02:00:00:00:00:20",
        "node": "node-b",
        "snapshot_prefix": "clean-",
        "app_id": "1",
        "installation_id": "2",
        "key_file": "/nowhere",
        "api_url": "https://github.invalid",
        "repository": "owner/repository",
        "labels": ["label"],
        "runner_root": "C:\\runner",
        "runner_user": "c4-runner",
        "guest_scripts": [],
        "filter_file": "/nowhere",
        "state_dir": directory,
        "qemu_run_dir": directory,
        # The same limits, small, so a case that runs one out stays short.
        "limits": {"poll": 1, "agent": 5, "online": 5, "offline": 5, "job": 20, "idle": 30, "retry_first": 1, "retry_max": 4},
    }

    def run(argv, **_):
        name = " ".join(argv[:3] if argv[:2] == ["qm", "guest"] else argv[:2])

        def perform():
            effect, output = world.command(argv)
            if isinstance(output, Failure):
                return types.SimpleNamespace(returncode=255, stdout="", stderr=output.message)
            if effect:
                effect()
            return types.SimpleNamespace(returncode=0, stdout=output, stderr="")

        done = world.call(name, perform)
        return done or types.SimpleNamespace(returncode=1, stdout="", stderr="stand-in failure")

    def opener(request, **_):
        path = request.full_url.removeprefix(config["api_url"])

        def perform():
            effect, body = world.request(request.get_method(), path)
            if effect:
                effect()
            return body

        missing = object()
        body = world.call(f"{request.get_method()} github", lambda: (perform(),))
        if body is None:
            raise OSError("stand-in failure")
        body = body[0]
        if body == 404:
            raise reset.urllib.error.HTTPError(request.full_url, 404, "Not Found", {}, None)
        return Response(body)

    def clock():
        return world.seconds

    def sleep(seconds):
        world.seconds += seconds
        if world.seconds > 10_000_000:
            raise Broken("the service waits for ever")

    # The service is restarted as systemd does after a crash, and as `release` does after a hold.
    for _ in range(20):
        github = reset.GitHub(config, run=run, opener=opener, now=lambda: 1_800_000_000 + world.seconds)
        service = reset.Service(config, reset.Node(config, run=run), github, clock=clock, sleep=sleep, now=clock)
        world.service = service
        try:
            service.run()
        except Crash:
            continue
        except Done:
            return world
        (world.directory / "hold").unlink(missing_ok=True)
    raise Broken("the service was restarted 20 times")


def check(cases: list[dict]) -> tuple[int, str | None]:
    """The handovers checked, and the first case the rule does not hold in."""
    parent = "/dev/shm" if os.path.isdir("/dev/shm") else None
    handovers = 0
    with tempfile.TemporaryDirectory(dir=parent) as directory, contextlib.redirect_stdout(io.StringIO()):
        for case in cases:
            try:
                handovers += simulate(directory, case).handovers
            except Broken as broken:
                return handovers, f"{broken}; interruptions (call number: kind): {case}"
    return handovers, None


class RuleTest(unittest.TestCase):
    def test_a_configuration_follows_only_a_rollback(self):
        parent = "/dev/shm" if os.path.isdir("/dev/shm") else None
        with tempfile.TemporaryDirectory(dir=parent) as directory, contextlib.redirect_stdout(io.StringIO()):
            undisturbed = simulate(directory, {})
        self.assertEqual(undisturbed.handovers, 1)
        # Two whole jobs' worth of places, so an interruption can also fall between jobs.
        places = 2 * undisturbed.calls + 2
        cases = [{}, *({at: kind} for at in range(places) for kind in KINDS)]
        cases += [
            {first: one, second: two}
            for first in range(places)
            for second in range(first + 1, places)
            for one in KINDS
            for two in KINDS
        ]
        workers = min(os.cpu_count() or 1, 4)
        with multiprocessing.get_context("fork").Pool(workers) as pool:
            results = pool.map(check, [cases[n::64] for n in range(64)])
        self.assertEqual([failure for _, failure in results if failure][:3], [])
        print(
            f"{len(cases)} cases, {places} places, {len(KINDS)} kinds, up to 2 interruptions, "
            f"{sum(count for count, _ in results)} handovers checked",
            file=sys.stderr,
        )


if __name__ == "__main__":
    unittest.main()
