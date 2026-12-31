"""Runs inside home-ops-ci-isolation-journey.sh's container, on the checkout's files in /fixture/repo."""
import base64
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import unittest

harness = SourceFileLoader("harness", str(Path(__file__).with_name("home-ops-jobs-container.py"))).load_module()

STATE = Path("/fixture/state")
CALLS = STATE / "calls"
KEPT = Path("/root/.local/state/home-ops/ci-isolation")
SESSION = harness.REPO / "infrastructure/base/arc/isolation-job/router-session.ts"
SOURCES = "10.9.0.20,10.9.0.5"
PASSWORD = "standin-router-password"
MAIN, CI = "10.0.0.4", "192.168.50.10"
AUTHORITY, CERTIFICATE, KEY = (base64.b64encode(value).decode() for value in
                               (b"standin-cluster-authority", b"standin-cluster-client", b"standin-cluster-admin-key"))
# k3s's own kubeconfig, as its admin file is laid out.
K3S = """apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: %s
    server: https://127.0.0.1:6443
  name: default
contexts:
- context:
    cluster: default
    user: default
  name: default
current-context: default
kind: Config
preferences: {}
users:
- name: default
  user:
    client-certificate-data: %s
    client-key-data: %s
""" % (AUTHORITY, CERTIFICATE, KEY)
# All that a kubectl working the cluster may be given: nothing else the CI machine's file says.
BUILT = {"apiVersion": "v1", "kind": "Config", "current-context": "ci",
         "clusters": [{"name": "ci", "cluster": {"server": "https://192.168.50.10:6443",
                                                 "certificate-authority-data": AUTHORITY}}],
         "users": [{"name": "ci", "user": {"client-certificate-data": CERTIFICATE, "client-key-data": KEY}}],
         "contexts": [{"name": "ci", "context": {"cluster": "ci", "user": "ci"}}]}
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
// Only that the router was asked: the request holds its password.
fs.appendFileSync("/fixture/state/calls", "router\\n")
const request = JSON.parse(fs.readFileSync(0, "utf8"))
const admitted = (list: string) => list.split(",").sort().join()
if (!readRouter || request.password !== "%s" || admitted(request.macbook) !== admitted("%s") || request.pin !== Array(32).fill("AB").join(":")) {
  process.exit(1)
} else process.stdout.write(JSON.stringify({ verified: true }))
""" % (PASSWORD, SOURCES)
KUBECTL = r'''#!/usr/bin/python3
import json, os, sys, time
from pathlib import Path
state = Path("/fixture/state")
args = sys.argv[1:]
action = next(word for word in args if word in ("config", "patch", "get", "create", "wait", "attach", "delete"))
# Reading a file contacts no server, so kubectl itself reads the kubeconfig and the template.
if action in ("config", "patch"):
    with (state / "calls").open("a") as calls:
        calls.write("kubectl " + action + "\n")
    os.execv("/usr/local/bin/kubectl-real", ["kubectl", *args])
if json.loads(Path(args[args.index("--kubeconfig") + 1]).read_text()) != json.loads((state / "built.json").read_text()):
    sys.exit(1)
with (state / "calls").open("a") as calls:
    calls.write("kubectl " + action + ("-pod" if action == "get" and "pod" in args else "") + "\n")
spec = json.loads(Path("/fixture/repo/template.json").read_text())
if action == "get" and "pod" in args:
    # Only the pod that was made may be read back: an empty answer for another name says nothing about it.
    if args[args.index("pod") + 1] != (state / "made").read_text():
        sys.exit(1)
    if (state / "pod").exists():
        print("pod/" + args[args.index("pod") + 1])
elif action == "get":
    print(json.dumps({"spec": {"values": {"template": {"spec": spec}}}}))
elif action == "create":
    pod = json.load(sys.stdin)
    (state / "made").write_text(pod["metadata"]["name"])
    (state / "agent").write_text(pod["spec"]["containers"][0]["command"][-1])
    (state / "pod").touch()
elif action == "attach":
    if (state / "hold").exists():
        (state / "held").touch()
        while (state / "hold").exists():
            time.sleep(0.05)
    # The pod reaches GitHub and nothing at home.
    os.environ.update(FAKE_NET="1", ROLE="pod", OPEN_PORT="80", CLOSED_PORT="9",
                      PYTHONPATH="/fixture/repo/infrastructure/base/arc/isolation-job/tests")
    os.execv(sys.executable, [sys.executable, "-u", "-c", (state / "agent").read_text()])
elif action == "delete":
    if (state / "delete-fails").exists() or args[args.index("pod") + 1] != (state / "made").read_text():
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
# Every machine of the job's fixed list answers on one of its ports, and the NAS on its storage port, from this
# container.
LISTENERS = """
import selectors, socket
selector = selectors.DefaultSelector()
for address, port in (("0.0.0.0", 80), ("0.0.0.0", 3260), ("1.1.1.1", 443), ("10.0.0.1", 443), ("10.0.0.5", 22),
                      ("10.0.0.6", 22)):
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((address, port))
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
        # setUp deletes root's state folder, which anywhere but in the test's container may hold real cleanup handles.
        if Path(__file__).resolve().parents[2] != harness.REPO or not Path("/.dockerenv").exists():
            raise RuntimeError("Run this through home-ops-ci-isolation-journey.sh")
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
        for address in (MAIN, "10.0.0.1", "10.0.0.5", "10.0.0.6", "10.0.0.7", CI, "192.168.20.1", "1.1.1.1"):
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
        (STATE / "built.json").write_text(json.dumps(BUILT))
        # A killed launcher leaves its folder behind.
        for left in Path("/tmp").glob("hop*"):
            shutil.rmtree(left)

    def command(self, hosts=None, sources=SOURCES, without=None, job="ci:network-isolation", pin=None):
        """The launcher's command and environment for one run, with the vault holding what it is to read."""
        hosts = hosts or {name: pair[1] for name, pair in self.hosts.items()}
        vault = {
            "unifi": {"ip": "10.0.0.1", "username": "home-ops-reader", "password": PASSWORD,
                      "tls-fingerprint": pin or ":".join(["AB"] * 32)},
            "k8s": {"ip": MAIN},
            "pve-node-2": {"host": "10.0.0.5", "hostname": "node-two"},
            "pve-next": {"host": "10.0.0.6"},
            "truenas": {"ip": "10.0.0.7"},
            "k8s-main-firstmate-ssh": {"host-key": hosts["main"], "public key": self.keys["main"][1],
                                       "private key": self.keys["main"][0]},
            "k8s-ci-firstmate-ssh": {"address": CI, "host-key": hosts["ci"], "public key": self.keys["ci"][1],
                                     "private key": self.keys["ci"][0]},
        }
        if without:
            item, field = without
            del vault[item][field]
        vaults = {"home-ops": vault, "agents": {}}
        (harness.VAULT / "items.json").write_text(json.dumps(
            {"token": harness.TOKEN, "vaults": vaults, "titles": {name: list(found) for name, found in vaults.items()}}))
        for path in (harness.FIXTURE / "out").iterdir():
            path.unlink()
        CALLS.write_text("")
        for name in ("main", "ci"):
            (harness.FIXTURE / (name + "_sshd.log")).write_text("")
        command = [str(harness.REPO / "scripts/bin/with-home-ops-secrets"), "--revision", self.revision,
                   "--receipt", str(harness.FIXTURE / "out/receipt"), "--job", job, "--input", sources]
        return command, {"PATH": "/usr/bin:/bin", "HOME": "/root", "OP_SERVICE_ACCOUNT_TOKEN": harness.TOKEN}

    def run_job(self, **changes):
        command, env = self.command(**changes)
        receipt = harness.FIXTURE / "out/receipt"
        done = subprocess.run(command, cwd=harness.REPO, env=env, capture_output=True, text=True)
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
            "ci-host kubeconfig", "kubectl config", "router", "kubectl patch", "kubectl get", "kubectl create", "kubectl wait", "kubectl attach",
            "kubectl delete", "kubectl get-pod", "main", "ci-host observe", "main"])
        self.assertIn("Runner probe pod confirmed removed.", kept["job.log"])
        for name in ("main", "ci"):
            self.assertEqual(self.accepted(name), {self.fingerprint(name)}, name)
        said = json.dumps(kept) + (harness.FIXTURE / "out/receipt").read_text()
        for secret in (PASSWORD, harness.TOKEN, KEY, "PRIVATE KEY"):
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
        [record] = KEPT.glob("*/evidence/pod-cleanup.json")
        handle = json.loads(record.read_text())
        name = handle.pop("name")
        self.assertRegex(name, r"^ci-isolation-[0-9a-f]{16}$")
        # Nothing in it names a file the run deletes.
        self.assertEqual(handle, {"namespace": "arc-runners"})
        (STATE / "delete-fails").unlink()
        first = set(KEPT.iterdir())
        code, receipt = self.run_job()
        self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
        # Nothing was asked of the router, the cluster or either machine.
        self.assertEqual((CALLS.read_text(), self.accepted("main"), self.accepted("ci")), ("", set(), set()))
        [second] = set(KEPT.iterdir()) - first
        self.assertIn("%s, pod %s in namespace arc-runners." % (record, name), (second / "job.log").read_text())
        self.assertTrue(record.exists())

    # HOO-1198: "with the smallest change": the check's strict host key rule holds for what the launcher hands it.
    def test_requested_a_machine_with_another_host_key_is_never_logged_in_to(self):
        for name in ("ci", "main"):
            with self.subTest(name):
                self.setUp()
                hosts = {machine: pair[1] for machine, pair in self.hosts.items()}
                hosts[name] = self.other
                code, receipt = self.run_job(hosts=hosts)
                self.assertEqual((code, receipt["STAGE"]), (1, "JOB"))
                self.assertEqual(self.accepted(name), set())
                self.assertNotIn("evidence/isolation-result.txt", self.kept())

    def assert_no_pod_or_result(self, code, receipt):
        self.assertEqual(code, 1)
        self.assertNotEqual(receipt["STAGE"], "OK")
        self.assertNotIn("kubectl create", CALLS.read_text())
        self.assertNotIn("evidence/isolation-result.txt", self.kept())

    # HOO-1198: "the check takes six fields on stdin while the launcher gives an empty one"; the fixed list added two.
    def test_requested_a_run_without_one_of_its_fields_makes_no_pod(self):
        for without in (("unifi", "ip"), ("unifi", "username"), ("unifi", "password"), ("k8s", "ip"),
                        ("pve-node-2", "host"), ("pve-node-2", "hostname"),
                        ("pve-next", "host"), ("truenas", "ip")):
            with self.subTest(without):
                self.setUp()
                self.assert_no_pod_or_result(*self.run_job(without=without))

    # HOO-1198: "the source address without the Mac-only ipconfig call". The router's answer stands in for a plan that
    # proposes a change when the addresses are not the ones it admits, in any order.
    def test_requested_a_wrong_source_list_makes_no_pod(self):
        self.assert_no_pod_or_result(*self.run_job(sources="10.9.0.20,10.9.0.99"))
        self.assertIn("router", CALLS.read_text())

    # HOO-1198: "the approved CI kubeconfig".
    def test_requested_a_kubeconfig_without_the_clusters_own_credentials_makes_no_pod(self):
        program = "exec: {apiVersion: client.authentication.k8s.io/v1, command: /bin/false}"
        for name, text in (
                ("another server", K3S.replace("127.0.0.1", "10.0.0.1")),
                ("a program for its credentials", K3S[:K3S.index("    client-certificate-data")] + "    " + program),
                ("files for its credentials", K3S.replace("certificate-data: " + CERTIFICATE, "certificate: /etc/hosts")),
                ("a second cluster", K3S.replace("contexts:", "- {name: two, cluster: {server: x}}\ncontexts:"))):
            with self.subTest(name):
                self.setUp()
                (STATE / "k3s.yaml").write_text(text)
                self.assert_no_pod_or_result(*self.run_job())
                # Refused once the offline reader has shown it, before any kubectl works the cluster.
                self.assertNotIn("kubectl patch", CALLS.read_text())

    # HOO-1198: "the approved CI kubeconfig": approved for the CI cluster, not for what its machine's file asks of
    # firstmate. Only the offline `config view` reads that file; a kubectl that works the cluster gets the rebuilt one.
    def test_requested_what_the_ci_machines_file_adds_never_reaches_a_cluster_operation(self):
        (STATE / "k3s.yaml").write_text(K3S.replace(
            "    server:", "    proxy-url: http://10.0.0.1:80\n    server:").replace(
            "    client-key-data:", "    exec: {apiVersion: client.authentication.k8s.io/v1, command: /bin/false}\n"
            "    client-key: /etc/hosts\n    client-key-data:"))
        code, receipt = self.run_job()
        self.assertEqual((code, receipt["STAGE"]), (0, "OK"), self.kept().get("job.log"))

    # HOO-1198: "Never print a secret": a launcher that is killed deletes nothing, and the run goes on without it.
    def test_requested_a_killed_launcher_leaves_no_cluster_key_on_disk(self):
        (STATE / "hold").touch()
        command, env = self.command()
        launcher = subprocess.Popen(command, cwd=harness.REPO, env=env)
        self.addCleanup(launcher.wait)
        self.addCleanup(launcher.kill)
        self.wait_for((STATE / "held").exists)
        launcher.kill()
        launcher.wait()

        def holding():
            return [str(path) for folder in ("/tmp", "/var/tmp", "/root", "/run", "/dev/shm")
                    for path in Path(folder).rglob("*")
                    if path.is_file() and not path.is_symlink() and KEY.encode() in path.read_bytes()]

        self.assertEqual(holding(), [])
        (STATE / "hold").unlink()
        # The run ends by itself, and with it the unit it ran in.
        self.wait_for(lambda: subprocess.run(
            ["systemctl", "--user", "is-active", "--quiet", "home-ops-changing-job.service"],
            env={"PATH": "/usr/bin:/bin", "XDG_RUNTIME_DIR": "/run/user/0"}).returncode)
        self.assertFalse((STATE / "pod").exists())
        self.assertEqual(holding(), [])

    def wait_for(self, reached):
        deadline = time.monotonic() + 120
        while not reached():
            self.assertLess(time.monotonic(), deadline, "waited too long")
            time.sleep(0.05)


if __name__ == "__main__":
    unittest.main()
