#!/usr/bin/env python3
"""Gives the windows-ci VM one CI job at a time, each from its clean snapshot.

This runs as root on the Proxmox node that holds the VM. resources/windows-ci
deploys it, with a config file, the GitHub App's private key and the node filter.

    reset.py run             the service: roll back, start, hand over one runner
                             configuration, watch the job, and again
    reset.py hold            wait for the job, stop the service and keep it stopped
    reset.py keep            hold the service until a release, after a probe reached a target or did not
                             show the storage target blocked
    reset.py resume          let the service run again, unless held for isolation
    reset.py release         record the release and let the service run
    reset.py report <url>    POST the readings to VictoriaMetrics
    reset.py timing          the stages of the last whole reset of the running service; 1 while there is none, 3 when held

The rule every change here keeps: Windows gets a runner configuration only when
the last thing done to its disk was the rollback to the clean snapshot. So no
step is ever resumed. After a failure, a restart or a power cut the service
begins again with the rollback.

Nothing printed here may hold the App key, a token or a runner configuration:
the journal keeps it.
"""

from __future__ import annotations

import base64
import fcntl
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

CONFIG_PATH = "/etc/windows-ci-reset/config.json"
UNIT = "windows-ci-reset.service"
RUNNER_PREFIX = "windows-ci-"
TABLE = ["bridge", "windows_ci"]

# Seconds.
DEFAULT_LIMITS = {
    "poll": 10,
    # From the VM's start until its guest agent answers.
    "agent": 600,
    # From the handover until GitHub shows the runner online.
    "online": 300,
    # A runner that went offline and did not come back.
    "offline": 300,
    # One job, from the first time GitHub shows the runner busy.
    "job": 1800,
    # A runner no job came to. The VM then starts over from the snapshot.
    "idle": 86400,
    # The longest wait after failed cycles in a row, which doubles from the first.
    "retry_first": 30,
    "retry_max": 600,
}


class StepFailed(Exception):
    """A cycle cannot go on. `step` names what failed, and the message is safe to log."""

    def __init__(self, step: str, message: str):
        super().__init__(message)
        self.step = step


class Stopped(Exception):
    """systemd asked the service to stop."""


class GitHubError(Exception):
    """A request GitHub did not answer with success. Never holds the answer's body."""

    def __init__(self, status: int | None, what: str):
        super().__init__(f"GitHub {'answered ' + str(status) if status else 'did not answer'} to {what}")
        self.status = status


def log(message: str) -> None:
    print(message, flush=True)


def load_config(path: str | None = None) -> dict:
    with open(path or os.environ.get("WINDOWS_CI_RESET_CONFIG", CONFIG_PATH)) as handle:
        config = json.load(handle)
    config["limits"] = {**DEFAULT_LIMITS, **config.get("limits", {})}
    return config


class Node:
    """The VM and the filter, through Proxmox's and nftables' own commands."""

    def __init__(self, config: dict, run=subprocess.run):
        self.config = config
        self.run = run
        self.vmid = str(config["vmid"])
        self.api = f"/nodes/{config['node']}/qemu/{self.vmid}"

    def command(self, step: str, argv: list[str], timeout: int = 120, stdin: str | None = None) -> str:
        try:
            done = self.run(argv, input=stdin, capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.SubprocessError) as error:
            raise StepFailed(step, f"{argv[0]} did not finish: {type(error).__name__}") from None
        if done.returncode != 0:
            # A guest command's output is the guest's, so none of it reaches the log.
            detail = "" if stdin is not None else ": " + (done.stderr.strip().splitlines() or [""])[0]
            raise StepFailed(step, f"{' '.join(argv[:3])} failed with exit code {done.returncode}{detail}")
        return done.stdout

    def read(self, step: str, path: str):
        out = self.command(step, ["pvesh", "get", path, "--output-format", "json"])
        try:
            return json.loads(out)
        except ValueError:
            raise StepFailed(step, f"pvesh get {path} answered no JSON") from None

    def status(self, step: str = "status") -> dict:
        return self.read(step, f"{self.api}/status/current")

    def clean_snapshot(self, step: str = "rollback") -> dict | None:
        """The newest clean snapshot: its name ends in the UTC time it was taken."""
        clean = [
            snapshot
            for snapshot in self.read(step, f"{self.api}/snapshot")
            if snapshot["name"].startswith(self.config["snapshot_prefix"])
        ]
        return max(clean, key=lambda snapshot: snapshot["name"]) if clean else None

    def stop(self) -> None:
        status = self.status("stop")
        # A power cut during a rollback leaves the VM locked. The rollback runs again
        # right after this, so the lock has nothing left to protect. Other locks are
        # somebody else's work and stay.
        if status.get("lock") == "rollback":
            self.command("stop", ["qm", "unlock", self.vmid])
        if status.get("status") != "stopped":
            self.command("stop", ["qm", "stop", self.vmid], timeout=300)

    def rollback(self) -> None:
        snapshot = self.clean_snapshot()
        if snapshot is None:
            raise StepFailed("rollback", "the VM has no clean snapshot")
        self.command("rollback", ["qm", "rollback", self.vmid, snapshot["name"]], timeout=600)

    def start(self) -> None:
        self.command("start", ["qm", "start", self.vmid], timeout=600)

    def process(self) -> str | None:
        """Which QEMU process runs the VM. It changes when anything stops and starts the VM."""
        try:
            with open(os.path.join(self.config.get("qemu_run_dir", "/var/run/qemu-server"), f"{self.vmid}.pid")) as handle:
                return handle.read().strip() or None
        except OSError:
            return None

    def agent_answers(self) -> bool:
        try:
            self.command("agent", ["qm", "guest", "cmd", self.vmid, "ping"], timeout=30)
        except StepFailed:
            return False
        return True

    def load_filter(self) -> None:
        self.command("filter", ["nft", "-f", self.config["filter_file"]])

    def filter_loaded(self) -> bool:
        try:
            self.command("filter", ["nft", "list", "table", *TABLE], timeout=30)
        except StepFailed:
            return False
        return True

    def secure_port(self) -> None:
        """Keeps the bridge from learning any address from the VM's port.

        The bridge learns a source address even from a frame the filter drops, so without
        this a job could take over another guest's address. The port exists only while
        the VM runs, and each start makes a new one that learns again.
        """
        tap = f"tap{self.vmid}i0"
        self.command("port", ["bridge", "link", "set", "dev", tap, "learning", "off"])
        # With learning off, this entry is how the bridge finds the VM.
        self.command("port", ["bridge", "fdb", "replace", self.config["vm_mac"], "dev", tap, "master", "static"])

    def port_secured(self) -> bool:
        try:
            out = self.command("port", ["bridge", "-d", "-j", "link", "show", "dev", f"tap{self.vmid}i0"], timeout=30)
            return json.loads(out)[0]["learning"] is False
        except (StepFailed, ValueError, LookupError, TypeError):
            return False

    def hand_over(self, configuration: str) -> None:
        """Starts the runner inside Windows. The configuration goes over stdin only."""
        parts = [configuration]
        for path in self.config["guest_scripts"]:
            with open(path) as handle:
                parts.append(handle.read())
        parts.append(
            "Invoke-Handover -JitConfig $JitConfig"
            f" -Root '{self.config['runner_root']}' -User '{self.config['runner_user']}'"
        )
        # The first line of stdin is the configuration and the rest is the script, so
        # neither a command line nor PowerShell's script block log gets the former.
        bootstrap = (
            "$in = [Console]::In.ReadToEnd(); $at = $in.IndexOf(\"`n\");"
            " $JitConfig = $in.Substring(0, $at).Trim();"
            " . ([scriptblock]::Create($in.Substring($at + 1)))"
        )
        out = self.command(
            "handover",
            [
                "qm", "guest", "exec", self.vmid, "--pass-stdin", "1", "--timeout", "180", "--",
                "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand",
                base64.b64encode(bootstrap.encode("utf-16-le")).decode(),
            ],
            timeout=240,
            stdin="\n".join(parts) + "\n",
        )
        try:
            answer = json.loads(out)
            code = answer.get("exitcode")
            said = str(answer.get("out-data", ""))
        except (ValueError, AttributeError):
            raise StepFailed("handover", "qm guest exec answered no JSON") from None
        if code != 0:
            # Only the fixed line the script writes about its own failure.
            stage = next(
                (line.strip() for line in said.splitlines() if line.startswith("stage=")), "no stage reported"
            )
            if configuration in stage:
                stage = "no stage reported"
            raise StepFailed("handover", f"the runner did not start in Windows ({stage[:200]})")


class GitHub:
    """The runner App's calls, with a token for one repository and runner administration only."""

    def __init__(self, config: dict, run=subprocess.run, opener=urllib.request.urlopen, now=time.time):
        self.config = config
        self.run = run
        self.opener = opener
        self.now = now
        self.cached: tuple[str, float] | None = None
        self.repository = config["repository"]

    def app_jwt(self) -> str:
        def encode(data: bytes) -> str:
            return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

        issued = int(self.now())
        header = encode(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
        claims = encode(json.dumps({"iat": issued - 60, "exp": issued + 540, "iss": str(self.config["app_id"])}).encode())
        unsigned = f"{header}.{claims}"
        # openssl reads the key file itself, so the key never enters this process.
        done = self.run(
            ["openssl", "dgst", "-sha256", "-sign", self.config["key_file"]],
            input=unsigned.encode(),
            capture_output=True,
            timeout=60,
        )
        if done.returncode != 0:
            raise GitHubError(None, "nothing: openssl could not sign with the App key")
        return f"{unsigned}.{encode(done.stdout)}"

    def send(self, method: str, path: str, bearer: str, body: dict | None = None):
        request = urllib.request.Request(
            self.config["api_url"] + path,
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {bearer}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "windows-ci-reset",
            },
        )
        what = f"{method} {path}"
        try:
            with self.opener(request, timeout=30) as response:
                text = response.read()
                return json.loads(text) if text else None
        except urllib.error.HTTPError as error:
            raise GitHubError(error.code, what) from None
        except Exception:
            raise GitHubError(None, what) from None

    def token(self) -> str:
        if self.cached and self.now() < self.cached[1]:
            return self.cached[0]
        answer = self.send(
            "POST",
            f"/app/installations/{self.config['installation_id']}/access_tokens",
            self.app_jwt(),
            {
                "repositories": [self.repository.split("/", 1)[1]],
                "permissions": {"administration": "write"},
            },
        )
        # A token lasts an hour; a new one is asked for well before that.
        self.cached = (answer["token"], self.now() + 2700)
        return answer["token"]

    def call(self, method: str, path: str, body: dict | None = None):
        try:
            return self.send(method, f"/repos/{self.repository}{path}", self.token(), body)
        except GitHubError as error:
            if error.status == 401:
                self.cached = None
            raise

    def new_runner(self, name: str) -> tuple[int, str]:
        answer = self.call(
            "POST",
            "/actions/runners/generate-jitconfig",
            {
                "name": name,
                "runner_group_id": 1,
                "labels": self.config["labels"],
                "work_folder": "_work",
            },
        )
        return answer["runner"]["id"], answer["encoded_jit_config"]

    def runner(self, runner_id: int) -> dict | None:
        """The runner, or None once GitHub has removed it, which it does after its one job."""
        try:
            return self.call("GET", f"/actions/runners/{runner_id}")
        except GitHubError as error:
            if error.status == 404:
                return None
            raise

    def delete_runner(self, runner_id: int) -> bool:
        """False when GitHub refuses, which it does while the runner runs a job."""
        try:
            self.call("DELETE", f"/actions/runners/{runner_id}")
        except GitHubError as error:
            if error.status == 422:
                return False
            if error.status != 404:
                raise
        return True

    def forget_old_runners(self) -> None:
        for runner in self.call("GET", "/actions/runners?per_page=100")["runners"]:
            if runner["name"].startswith(RUNNER_PREFIX):
                self.delete_runner(runner["id"])


class Service:
    def __init__(self, config: dict, node: Node, github: GitHub, clock=time.monotonic, sleep=time.sleep, now=time.time):
        self.config = config
        self.limits = config["limits"]
        self.node = node
        self.github = github
        self.clock = clock
        self.sleep = sleep
        self.now = now
        self.stopping = False
        # When each stage of this cycle ended, for `reset.py timing`: monotonic, so a clock that is set
        # mid-reset changes no stage.
        self.times: dict[str, float] = {}
        # systemd's name for this start of the service.
        self.invocation = os.environ.get("INVOCATION_ID", "")

    # --- state kept for the readings, which decides nothing about the VM ---

    def state_path(self, name: str) -> str:
        return os.path.join(self.config["state_dir"], name)

    def held(self) -> bool:
        return held(self.config["state_dir"])

    def read_state(self) -> dict:
        try:
            with open(self.state_path("state.json")) as handle:
                state = json.load(handle)
            return state if isinstance(state, dict) else {}
        except (OSError, ValueError):
            return {}

    def write_state(self, **changes) -> None:
        state = {**self.read_state(), **changes}
        temporary = self.state_path("state.json.new")
        with open(temporary, "w") as handle:
            json.dump(state, handle)
        os.replace(temporary, self.state_path("state.json"))

    def failed(self) -> int:
        failures = self.read_state().get("failures", 0) + 1
        self.write_state(failures=failures, last_failure=int(self.now()))
        return failures

    def succeeded(self) -> None:
        if self.read_state().get("failures"):
            self.write_state(failures=0)

    # --- the cycle ---

    def pause(self, seconds: float) -> None:
        """Waits, and gives up at once when systemd asks the service to stop."""
        end = self.clock() + seconds
        while True:
            if self.stopping:
                raise Stopped
            left = end - self.clock()
            if left <= 0:
                return
            self.sleep(min(left, 1))

    def reset(self) -> None:
        """Stops the VM and rolls it back to the clean snapshot."""
        self.node.stop()
        self.node.rollback()

    def cycle(self) -> None:
        # Loaded again each time, so the VM never starts beside a flushed ruleset.
        self.times = {"started": self.clock()}
        self.node.load_filter()
        self.reset()
        self.times["rolled_back"] = self.clock()
        self.node.start()
        process = self.node.process()
        if process is None:
            raise StepFailed("start", "the VM has no QEMU process after its start")
        self.node.secure_port()

        deadline = self.clock() + self.limits["agent"]
        while not self.node.agent_answers():
            if self.clock() > deadline:
                raise StepFailed("agent", "the guest agent did not answer in time")
            self.pause(self.limits["poll"])
        self.times["booted"] = self.clock()
        if self.held():
            return

        name = f"{RUNNER_PREFIX}{time.strftime('%Y%m%d%H%M%S', time.gmtime(self.now()))}-{secrets.token_hex(3)}"
        try:
            self.github.forget_old_runners()
            runner_id, configuration = self.github.new_runner(name)
        except GitHubError as error:
            raise StepFailed("github", str(error)) from None

        # The last checks before the handover, with nothing that waits in between.
        if self.held() or self.stopping:
            self.remove(runner_id)
            return
        if not self.node.port_secured():
            raise StepFailed("port", "the VM's bridge port learns addresses")
        if not self.node.filter_loaded():
            raise StepFailed("filter", "the node filter is not loaded")
        if self.node.process() != process:
            raise StepFailed("start", "something else stopped or started the VM after the rollback")
        self.node.hand_over(configuration)
        self.times["handed"] = self.clock()
        log(f"Runner {name} is starting in Windows.")
        self.watch(runner_id, name)

    def remove(self, runner_id: int) -> bool:
        try:
            return self.github.delete_runner(runner_id)
        except GitHubError as error:
            log(str(error))
            return False

    def watch(self, runner_id: int, name: str) -> None:
        """Returns when the VM is to start over: the job ended or a limit passed."""
        handed = self.clock()
        online = False
        busy_since = offline_since = None
        while True:
            self.pause(self.limits["poll"])
            now = self.clock()
            if not self.node.filter_loaded():
                raise StepFailed("filter", "the node filter is gone")
            if self.node.status().get("status") != "running":
                if not online:
                    raise StepFailed("online", "the VM stopped before the runner came online")
                log("The VM stopped.")
                return
            if not self.node.port_secured():
                raise StepFailed("port", "the VM's bridge port learns addresses")
            try:
                runner = self.github.runner(runner_id)
            except GitHubError as error:
                log(str(error))
            else:
                if runner is None:
                    log(f"Runner {name} finished its job.")
                    self.succeeded()
                    return
                if runner["status"] == "online":
                    if not online:
                        self.write_state(last_reset={**self.times, "online": self.clock(), "invocation": self.invocation})
                    online, offline_since = True, None
                    self.succeeded()
                elif offline_since is None:
                    offline_since = now
                if runner.get("busy") and busy_since is None:
                    busy_since = now
                    log(f"Runner {name} took a job.")
                if self.held() and not runner.get("busy") and self.remove(runner_id):
                    log("Held: removed the idle runner.")
                    return
            if busy_since is not None and now - busy_since > self.limits["job"]:
                log("The job passed its time limit.")
                return
            if not online and now - handed > self.limits["online"]:
                self.remove(runner_id)
                raise StepFailed("online", "the runner did not come online in time")
            if offline_since is not None and online and now - offline_since > self.limits["offline"]:
                log("The runner stayed offline.")
                return
            if busy_since is None and now - handed > self.limits["idle"]:
                # GitHub refuses while a job runs that this loop has not seen yet.
                if self.remove(runner_id) or now - handed > self.limits["idle"] + self.limits["job"]:
                    log("No job came, so the VM starts over.")
                    return

    def run(self) -> None:
        while not self.stopping:
            try:
                if self.held():
                    return
                self.cycle()
                if self.held():
                    self.reset()
                    return
            except Stopped:
                return
            except StepFailed as error:
                self.recover(error.step, str(error))
            except Exception as error:  # a surprise must not end the service or print values
                self.recover("unexpected", type(error).__name__)

    def recover(self, step: str, message: str) -> None:
        failures = self.failed()
        log(f"The {step} step failed: {message}")
        try:
            # A VM that may run a job must not stay up through the wait.
            self.node.stop()
        except StepFailed as error:
            log(str(error))
        wait = min(self.limits["retry_first"] * 2 ** min(failures - 1, 16), self.limits["retry_max"])
        try:
            self.pause(wait)
        except Stopped:
            pass


def lock(path: str, timeout: float | None, clock=time.monotonic, sleep=time.sleep):
    """Holds `path` until the returned file is closed: one process works on the VM at a time."""
    handle = open(path, "a")
    if timeout is None:
        fcntl.flock(handle, fcntl.LOCK_EX)
        return handle
    end = clock() + timeout
    while True:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return handle
        except BlockingIOError:
            if clock() > end:
                handle.close()
                raise StepFailed("hold", "the service did not stop in time") from None
            sleep(1)


def awaiting_initial_probe(state_dir: str) -> bool:
    # Require positive evidence so an interrupted install or a missing state file fails closed.
    return not os.path.exists(os.path.join(state_dir, "released"))


def maintenance_or_reached_hold(state_dir: str) -> bool:
    return any(os.path.exists(os.path.join(state_dir, name)) for name in ("hold", "reached"))


def held(state_dir: str) -> bool:
    return awaiting_initial_probe(state_dir) or maintenance_or_reached_hold(state_dir)


def hold(config: dict) -> int:
    """Returns once the service has let go of the VM. A running job finishes first."""
    path = os.path.join(config["state_dir"], "hold")
    with open(path, "w") as handle:
        handle.write(f"{int(time.time())}\n")
    limits = config["limits"]
    try:
        lock(config["lock_file"], limits["agent"] + limits["job"] + limits["online"]).close()
    except StepFailed as error:
        os.remove(path)
        log(f"{error}. The hold is removed.")
        return 1
    log("The service is held.")
    return 0


def keep(config: dict) -> int:
    """Holds the service until `release`: a `resume` leaves it held."""
    with open(os.path.join(config["state_dir"], "reached"), "w") as handle:
        handle.write(f"{int(time.time())}\n")
    return 0


def resume(config: dict) -> int:
    """End the maintenance hold, not an isolation hold."""
    state_dir = config["state_dir"]
    try:
        os.remove(os.path.join(state_dir, "hold"))
    except FileNotFoundError:
        pass
    if os.path.exists(os.path.join(state_dir, "reached")):
        log("The service stays held: the last isolation probe did not prove it safe. A probe that passes releases it.")
        return 0
    if awaiting_initial_probe(state_dir):
        log("The service stays held until the first isolation probe passes or an operator releases it.")
        return 0
    return subprocess.run(["systemctl", "start", "--no-block", UNIT]).returncode


def release(config: dict) -> int:
    """Ends every hold: by hand, or after a probe that passed."""
    state_dir = config["state_dir"]
    with open(os.path.join(state_dir, "released"), "a"):
        pass
    try:
        os.remove(os.path.join(state_dir, "reached"))
    except FileNotFoundError:
        pass
    return resume(config)


STAGES = {"rollback": "rolled_back", "boot": "booted", "handover": "handed", "online": "online"}


def timing(config: dict, run=subprocess.run) -> int:
    """Prints the seconds of each stage of one whole reset, made by this start of the service."""
    if held(config["state_dir"]):
        log("The service is held, so it makes no reset.")
        return 3
    state = Service(config, None, None).read_state()
    last = state.get("last_reset")
    # Asked after the state is read, so a service that restarted in between does not get the old one's reset.
    shown = run(["systemctl", "show", "--property=ActiveState", "--property=InvocationID", UNIT],
                capture_output=True, text=True)
    unit = dict(line.split("=", 1) for line in shown.stdout.splitlines() if "=" in line)
    running = unit.get("InvocationID") if shown.returncode == 0 and unit.get("ActiveState") == "active" else None
    if not running or not last or last.get("invocation") != running:
        log("No reset has gone from its start to a runner online since the service started.")
        return 1
    before = last["started"]
    for stage, end in STAGES.items():
        log(f"{stage} {last[end] - before:.0f} s")
        before = last[end]
    log(f"total {last['online'] - last['started']:.0f} s")
    return 0


def readings(config: dict, node: Node, host: str, now: float, run=subprocess.run) -> str:
    """The node's own report, in Prometheus text form. It runs apart from the service."""
    state = Service(config, node, None).read_state()
    active = run(["systemctl", "is-active", "--quiet", UNIT]).returncode == 0
    state_dir = config["state_dir"]
    blocked = maintenance_or_reached_hold(state_dir)
    awaiting = awaiting_initial_probe(state_dir)
    values = {
        "windows_ci_reset_service_active": int(active),
        "windows_ci_reset_held": int(awaiting or blocked),
        "windows_ci_reset_initial_hold": int(awaiting and not blocked),
        "windows_ci_reset_consecutive_failures": state.get("failures", 0),
    }
    if state.get("last_failure"):
        values["windows_ci_reset_last_failure_timestamp_seconds"] = state["last_failure"]
    try:
        snapshot = node.clean_snapshot("report")
        if snapshot and snapshot.get("snaptime"):
            values["windows_ci_reset_clean_snapshot_timestamp_seconds"] = snapshot["snaptime"]
    except StepFailed as error:
        print(error, file=sys.stderr)
    # The heartbeat is last, so it appears only when the run got this far.
    values["windows_ci_reset_push_timestamp_seconds"] = int(now)
    return "".join(f'{name}{{host="{host}"}} {value}\n' for name, value in values.items())


def main(argv: list[str]) -> int:
    command = argv[0] if argv else ""
    if command not in ("run", "hold", "keep", "resume", "release", "report", "timing") or len(argv) != (2 if command == "report" else 1):
        print(__doc__, file=sys.stderr)
        return 2
    config = load_config()
    if command == "hold":
        return hold(config)
    if command == "timing":
        return timing(config)
    if command in ("keep", "resume", "release"):
        return {"keep": keep, "resume": resume, "release": release}[command](config)
    node = Node(config)
    if command == "report":
        body = readings(config, node, socket.gethostname(), time.time())
        request = urllib.request.Request(argv[1], data=body.encode(), method="POST")
        with urllib.request.urlopen(request, timeout=30) as response:
            response.read()
        return 0
    service = Service(config, node, GitHub(config))

    def stop(_signal, _frame):
        service.stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    held = lock(config["lock_file"], None)
    try:
        service.run()
    finally:
        held.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
