"""Runs inside home-ops-ci-isolation-journey.sh's container, on the checkout's files in /fixture/repo."""
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import unittest

harness = SourceFileLoader("harness", str(Path(__file__).with_name("home-ops-jobs-container.py"))).load_module()

STATE = Path("/fixture/state")
CALLS = STATE / "calls"
KEPT = Path("/root/.local/state/home-ops/ci-isolation")
SESSION = harness.REPO / "infrastructure/base/arc/isolation-job/router-session.ts"
SOURCES = "10.9.0.20,10.9.0.5"
PASSWORD = "standin-router-password"
MAIN, CI = "10.0.0.4", "192.168.50.10"
K3S = "apiVersion: v1\nclusters:\n- cluster:\n    server: https://127.0.0.1:6443\nusers: standin-cluster-admin\n"
# The job's clock decides whether it may start before the nightly update.
LAUNCHER_CLOCK = """
import sys, time
if any(word.endswith("/with-home-ops-secrets") for word in sys.orig_argv):
    time.time = lambda: %d
""" % harness.NOON
# What the router answers, through the same `yarn tsx` the job runs. The real session is imported, so that a package
# or path it needs and the job's copy lacks fails here; apps/unifi's isolation-session test covers what it reads.
ROUTER = """
import * as fs from "node:fs"
import { readRouter } from "./router-session-real"
const request = JSON.parse(fs.readFileSync(0, "utf8"))
const network = (name: string, ip_subnet: string) =>
  ({ name, purpose: "corporate", enabled: true, ip_subnet, ipv6_interface_type: "none" })
if (!readRouter || request.password !== "%s" || request.macbook !== "%s" || request.pin !== Array(32).fill("AB").join(":")) {
  process.exit(1)
}
process.stdout.write(JSON.stringify({
  dynamic_forwards_excluded: true,
  networks: [
    network("Home", "10.0.0.1/8"),
    { name: "Storage", purpose: "vlan-only", enabled: true },
    network("CI", "192.168.50.1/24"),
    { name: "WAN", purpose: "wan", enabled: true, networkgroup: "WAN", ipv6_interface_type: "none" },
  ],
  forwards: [],
  clients: [{ ip: "10.0.0.42" }],
  health: [{ subsystem: "wan", wan_ip: "8.8.8.8" }],
}))
""" % (PASSWORD, SOURCES)
KUBECTL = r'''#!/usr/bin/python3
import json, os, sys
from pathlib import Path
state = Path("/fixture/state")
args = sys.argv[1:]
action = next(word for word in args if word in ("patch", "get", "create", "wait", "attach", "delete"))
# The run's own kubeconfig, pointed at the CI machine.
if "server: https://192.168.50.10:6443" not in Path(args[args.index("--kubeconfig") + 1]).read_text():
    sys.exit(1)
with (state / "calls").open("a") as calls:
    calls.write("kubectl " + action + "\n")
spec = json.loads(Path("/fixture/repo/template.json").read_text())
if action in ("patch", "get"):
    print(json.dumps({"spec": {"values": {"template": {"spec": spec}}}}))
elif action == "create":
    (state / "agent").write_text(json.load(sys.stdin)["spec"]["containers"][0]["command"][-1])
    (state / "pod").touch()
elif action == "attach":
    # The pod reaches GitHub and nothing at home.
    os.environ.update(FAKE_NET="1", ROLE="pod", OPEN_PORT="80", CLOSED_PORT="9",
                      PYTHONPATH="/fixture/repo/infrastructure/base/arc/isolation-job/tests")
    os.execv(sys.executable, [sys.executable, "-u", "-c", (state / "agent").read_text()])
elif action == "delete":
    if (state / "delete-fails").exists():
        sys.exit(1)
    (state / "pod").unlink(missing_ok=True)
'''
# The CI machine's sshd runs this for any command: its kubeconfig, or a host observation that the packet tests of
# tests/phone_job_lab.py cover for real.
CI_HOST = r'''#!/usr/bin/python3
import base64, json, os, sys
from pathlib import Path
state = Path("/fixture/state")
command = os.environ.get("SSH_ORIGINAL_COMMAND", "")
kubeconfig = command == "cat /etc/rancher/k3s/k3s.yaml"
with (state / "calls").open("a") as calls:
    calls.write("ci-host " + ("kubeconfig" if kubeconfig else "observe") + "\n")
if kubeconfig:
    sys.stdout.write((state / "k3s.yaml").read_text())
    sys.exit(0)
data = json.loads(sys.stdin.buffer.readline())
if (state / "target-answers").exists():
    print(json.dumps({"ok": False, "reached": True}))
    sys.exit(0)
before = json.loads(base64.b64decode(data["before"]))
targets = json.loads(base64.b64decode(data["inventory"]))["targets"]
result = {"phase": "host", "session": before["session"], "inventory": before["inventory"],
          "targets": ["refused"] * len(targets), "public": "open"}
print(json.dumps({"ok": True, "host": base64.b64encode(json.dumps(result).encode()).decode()}))
'''
# Every address the router answer names answers on port 80, and the NAS on its storage port, from this container.
LISTENERS = """
import selectors, socket
selector = selectors.DefaultSelector()
for port in (80, 443, 3260):
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("1.1.1.1" if port == 443 else "0.0.0.0", port))
    server.listen(128)
    selector.register(server, selectors.EVENT_READ)
print("ready", flush=True)
while True:
    for key, _ in selector.select():
        key.fileobj.accept()[0].close()
"""


def run(*command, **options):
    return subprocess.run(command, check=True, capture_output=True, text=True, **options).stdout


def start_sshd(name, address, host_key, forced):
    """OpenSSH's own server as one machine, which lets in only what that machine's authorized_keys holds."""
    key = harness.FIXTURE / (name + "_host_key")
    key.write_text(host_key)
    key.chmod(0o600)
    config = harness.FIXTURE / (name + "_sshd_config")
    config.write_text("ListenAddress %s\nHostKey %s\nAuthorizedKeysFile %s\nPidFile /run/sshd/%s.pid\n"
                      "PasswordAuthentication no\nLogLevel VERBOSE\nStrictModes no\nForceCommand %s\n"
                      % (address, key, harness.FIXTURE / (name + "_authorized_keys"), name, forced))
    run("/usr/sbin/sshd", "-f", str(config), "-E", str(harness.FIXTURE / (name + "_sshd.log")))


class Journey(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        harness.start_user_manager()
        for folder in (harness.VAULT, harness.STORE, harness.PROFILE, harness.NODE_PROGRAM.parent,
                       harness.FIXTURE / "out", STATE, Path("/run/sshd"), Path("/root/.ssh")):
            folder.mkdir(parents=True, exist_ok=True)
        with open("/etc/python3.12/sitecustomize.py", "a") as site:
            site.write(LAUNCHER_CLOCK)
        shutil.copy("/usr/local/bin/node", harness.NODE_PROGRAM)
        # The launcher starts a tool only from the Nix store.
        for name, text in (("op", harness.OP), ("kubectl", KUBECTL)):
            (harness.STORE / name).write_text(text)
            (harness.STORE / name).chmod(0o755)
            (harness.PROFILE / name).symlink_to(harness.STORE / name)
        for address in (MAIN, "10.0.0.1", "10.0.0.42", CI, "192.168.50.1", "192.168.20.1", "8.8.8.8", "1.1.1.1"):
            run("ip", "address", "add", address + "/32", "dev", "lo")
        cls.listeners = subprocess.Popen(["/usr/bin/python3", "-c", LISTENERS], stdout=subprocess.PIPE)
        cls.listeners.stdout.readline()
        cls.hosts = {name: harness.key_pair(name + " host") for name in ("main", "ci")}
        cls.keys = {name: harness.key_pair(name + " login") for name in ("main", "ci")}
        cls.other = harness.key_pair("another machine")[1]
        (harness.FIXTURE / "ci-host").write_text(CI_HOST)
        (harness.FIXTURE / "ci-host").chmod(0o755)
        main = harness.FIXTURE / "main"
        main.write_text('#!/bin/sh\necho main >>%s\nexec /bin/sh -c "$SSH_ORIGINAL_COMMAND"\n' % CALLS)
        main.chmod(0o755)
        for name, address, forced in (("main", MAIN, main), ("ci", CI, harness.FIXTURE / "ci-host")):
            # The line set-up-firstmate-keys installs. Here the job's address is the machine's own.
            (harness.FIXTURE / (name + "_authorized_keys")).write_text(
                'restrict,from="%s" %s\n' % (address, cls.keys[name][1]))
            start_sshd(name, address, cls.hosts[name][0], forced)
        SESSION.rename(SESSION.with_name("router-session-real.ts"))
        SESSION.write_text(ROUTER)
        git = ["git", "-C", str(harness.REPO), "-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        run(*git, "init", "-q")
        run(*git, "add", "-A")
        run(*git, "commit", "-qm", "fixture")
        cls.revision = run(*git, "rev-parse", "HEAD").strip()

    @classmethod
    def tearDownClass(cls):
        cls.listeners.kill()
        cls.listeners.wait()
        cls.listeners.stdout.close()

    def setUp(self):
        shutil.rmtree(KEPT, True)
        shutil.rmtree(STATE)
        STATE.mkdir()
        (STATE / "k3s.yaml").write_text(K3S)

    def run_job(self, hosts=None):
        hosts = hosts or {name: pair[1] for name, pair in self.hosts.items()}
        vault = {
            "unifi": {"ip": "10.0.0.1", "username": "home-ops-reader", "password": PASSWORD,
                      "tls-fingerprint": ":".join(["AB"] * 32)},
            "k8s": {"ip": MAIN},
            "pve-node-2": {"host": "10.0.0.5", "hostname": "node-two"},
            "k8s-main-firstmate-ssh": {"host-key": hosts["main"], "public key": self.keys["main"][1],
                                       "private key": self.keys["main"][0]},
            "k8s-ci-firstmate-ssh": {"address": CI, "host-key": hosts["ci"], "public key": self.keys["ci"][1],
                                     "private key": self.keys["ci"][0]},
        }
        vaults = {"home-ops": vault, "agents": {}}
        (harness.VAULT / "items.json").write_text(json.dumps(
            {"token": harness.TOKEN, "vaults": vaults, "titles": {name: list(found) for name, found in vaults.items()}}))
        for path in (harness.FIXTURE / "out").iterdir():
            path.unlink()
        CALLS.write_text("")
        for name in ("main", "ci"):
            (harness.FIXTURE / (name + "_sshd.log")).write_text("")
        receipt = harness.FIXTURE / "out/receipt"
        done = subprocess.run([str(harness.REPO / "scripts/bin/with-home-ops-secrets"), "--revision", self.revision,
                               "--receipt", str(receipt), "--job", "ci:network-isolation", "--input", SOURCES],
                              cwd=harness.REPO,
                              env={"PATH": "/usr/bin:/bin", "HOME": "/root", "OP_SERVICE_ACCOUNT_TOKEN": harness.TOKEN},
                              capture_output=True, text=True)
        self.assertEqual(done.stdout + done.stderr, "")
        # The kubeconfig and the job's other files go with the launcher's folder.
        self.assertEqual(list(Path("/tmp").glob("hop*")), [])
        print(receipt.read_text().replace("\n", " "), flush=True)
        return done.returncode, dict(line.split("=", 1) for line in receipt.read_text().splitlines())

    def kept(self):
        """What the runs left in the account's state folder: each file's text, by its path below a run's folder."""
        return {str(path.relative_to(KEPT).relative_to(path.relative_to(KEPT).parts[0])): path.read_text()
                for path in KEPT.rglob("*") if path.is_file()}

    def accepted(self, name):
        """The fingerprints of the keys that machine let in."""
        return {line.split()[-1] for line in (harness.FIXTURE / (name + "_sshd.log")).read_text().splitlines()
                if "Accepted publickey for root" in line}

    def fingerprint(self, name):
        return run("ssh-keygen", "-lf", "-", input=self.keys[name][1]).split()[1]

    # HOO-1198: "Add the CI cluster isolation check ... to the reviewed job list, so it runs from firstmate".
    def test_requested_the_job_passes_with_each_machines_own_key_and_keeps_only_private_results(self):
        code, receipt = self.run_job()
        kept = self.kept()
        self.assertEqual((code, receipt["STAGE"], receipt["CHANGES"]), (0, "OK", "yes"), kept.get("job.log"))
        self.assertIn("TCP isolation checks passed", kept["job.log"])
        self.assertIn("Runner pod: passed", kept["evidence/isolation-result.txt"])
        self.assertNotIn("evidence/pod-cleanup.json", kept)
        self.assertEqual(CALLS.read_text().split("\n")[:-1], [
            "ci-host kubeconfig", "kubectl patch", "kubectl get", "kubectl create", "kubectl wait", "kubectl attach",
            "kubectl delete", "main", "ci-host observe", "main"])
        for name in ("main", "ci"):
            self.assertEqual(self.accepted(name), {self.fingerprint(name)}, name)
        said = json.dumps(kept) + (harness.FIXTURE / "out/receipt").read_text()
        for secret in (PASSWORD, harness.TOKEN, "standin-cluster-admin", "PRIVATE KEY"):
            self.assertNotIn(secret, said)
        self.assertNotRegex(said.replace(receipt["INPUT"], ""), r"(?:\d{1,3}\.){3}\d{1,3}")
        self.assertEqual({path.stat().st_mode & 0o077 for path in KEPT.rglob("*")}, {0})

    # HOO-1198: "fails on any verdict but passed".
    def test_requested_a_target_that_answers_the_ci_host_fails_the_run(self):
        (STATE / "target-answers").touch()
        code, receipt = self.run_job()
        self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
        kept = self.kept()
        self.assertIn("CI host isolation failed: a target answered", kept["job.log"])
        self.assertNotIn("evidence/isolation-result.txt", kept)

    # HOO-1198: "private evidence kept when pod cleanup is uncertain".
    def test_requested_an_unconfirmed_cleanup_keeps_its_handle_and_stops_the_next_run(self):
        (STATE / "delete-fails").touch()
        code, receipt = self.run_job()
        self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
        handle = json.loads(self.kept()["evidence/pod-cleanup.json"])
        self.assertRegex(handle["name"], r"^ci-isolation-[0-9a-f]{16}$")
        (STATE / "delete-fails").unlink()
        code, receipt = self.run_job()
        self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
        # Nothing was asked of the cluster or either machine.
        self.assertEqual((CALLS.read_text(), self.accepted("main"), self.accepted("ci")), ("", set(), set()))
        self.assertEqual(len(list(KEPT.iterdir())), 1)

    # HOO-1198: "with the smallest change": the check's strict host key rule holds for what the launcher hands it.
    def test_requested_a_machine_with_another_host_key_is_never_logged_in_to(self):
        for name in ("ci", "main"):
            with self.subTest(name):
                self.setUp()
                hosts = {machine: pair[1] for machine, pair in self.hosts.items()}
                hosts[name] = self.other
                code, receipt = self.run_job(hosts)
                self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
                self.assertEqual(self.accepted(name), set())
                self.assertNotIn("evidence/isolation-result.txt", self.kept())


if __name__ == "__main__":
    unittest.main()
