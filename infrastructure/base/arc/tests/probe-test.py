#!/usr/bin/env python3
"""Exercise both probe layers with real TCP sockets and an isolated firewall."""

import contextlib
import glob
import hashlib
import importlib.util
import io
import itertools
import json
import os
import pathlib
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock

PROBE = pathlib.Path(__file__).resolve().parents[1] / "probe.py"
SPEC = importlib.util.spec_from_file_location("runner_probe", PROBE)
PROBE_MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE_MODULE)
LOADER = glob.glob("/opt/probe-nft/lib/ld-musl-*.so.1")[0]
NFT = [LOADER, "--library-path", "/opt/probe-nft/lib:/opt/probe-nft/usr-lib", "/opt/probe-nft/nft"]


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        pass


class ProbeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.servers = [socketserver.ThreadingTCPServer(("0.0.0.0", 0), Handler) for _ in range(4)]
        cls.threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in cls.servers]
        for thread in cls.threads:
            thread.start()

    @classmethod
    def tearDownClass(cls):
        for server in cls.servers:
            server.shutdown()
            server.server_close()
        for thread in cls.threads:
            thread.join()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        os.chmod(self.temp.name, 0o777)
        self.root = pathlib.Path(self.temp.name)
        ports = [server.server_address[1] for server in self.servers]
        self.inventory = self.root / "inventory.json"
        self.inventory.write_text(json.dumps({
            "home_ranges": ["127.0.0.0/8"],
            "router_addresses": ["127.0.0.1"],
            "forwards": [{"address": "127.0.0.1", "protocol": "tcp", "port": ports[2]}],
            "targets": [
                {"kind": "home", "address": "127.0.0.1", "port": ports[0]},
                {"kind": "router", "address": "127.0.0.1", "port": ports[1]},
                {"kind": "forward", "address": "127.0.0.1", "port": ports[2]},
            ],
            "public": {"address": "127.0.0.1", "port": ports[3]},
        }))
        self.ports = ports

    def closed_port(self):
        # Bound and never listening: Linux refuses connections to it, and gives the port to no other program.
        closed = socket.socket()
        self.addCleanup(closed.close)
        closed.bind(("127.0.0.1", 0))
        return closed.getsockname()[1]

    def tearDown(self):
        subprocess.run(NFT + ["delete", "table", "inet", "probe_test"], capture_output=True, check=False)
        self.temp.cleanup()

    def probe(self, mode, *args, uid=1001):
        result = subprocess.run(
            ["setpriv", f"--reuid={uid}", f"--regid={uid}", "--clear-groups", "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all", "--no-new-privs", "python3", str(PROBE), mode,
             "--inventory", str(self.inventory), "--test-private-public", "--timeout", "0.5", *map(str, args)],
            capture_output=True, text=True, timeout=20, check=False,
        )
        for address in ("127.0.0.1", "127.0.0.2"):
            self.assertNotIn(address, result.stdout + result.stderr)
        return result

    def verify(self, *args):
        original = sys.argv
        output = io.StringIO()
        try:
            sys.argv = [str(PROBE), "verify", "--inventory", str(self.inventory), "--test-private-public", *map(str, args)]
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                result = PROBE_MODULE.main()
        finally:
            sys.argv = original
        for address in ("127.0.0.1", "127.0.0.2"):
            self.assertNotIn(address, output.getvalue())
        return result

    def block_targets(self):
        rules = "table inet probe_test {\nchain output {\ntype filter hook output priority 0; policy accept;\n"
        rules += "ip daddr 127.0.0.1 tcp dport { " + ", ".join(map(str, self.ports[:3])) + " } reject with tcp reset\n}\n}\n"
        result = subprocess.run(NFT + ["-f", "-"], input=rules, text=True, capture_output=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_both_layers_pass_with_reachable_controls_and_blocked_targets(self):
        before, host, after, pod_file = (self.root / name for name in ("before.json", "host.json", "after.json", "pod.json"))
        self.assertEqual(self.probe("control-before", "--out", before).returncode, 0)
        self.block_targets()
        pod = self.probe("pod", "--out", "-", "--test-github-port", self.ports[3])
        self.assertEqual(pod.returncode, 0, pod.stderr)
        pod_file.write_text(next(line.removeprefix("PROBE_RESULT=") for line in pod.stdout.splitlines() if line.startswith("PROBE_RESULT=")))
        self.assertIn("refused from a runner pod", pod.stdout)
        self.assertNotIn("blocked from the CI host", pod.stdout)
        host_result = self.probe("host", "--before", before, "--out", host)
        self.assertEqual(host_result.returncode, 2, host_result.stderr)
        self.assertIn("control-after check is required", host_result.stdout)
        subprocess.run(NFT + ["delete", "table", "inet", "probe_test"], check=True, capture_output=True)
        self.assertEqual(self.probe("control-after", "--before", before, "--host-result", host, "--out", after).returncode, 0)
        checked = self.probe("verify", "--before", before, "--host-result", host, "--after", after, "--pod-result", pod_file)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertIn("blocked from the CI host", checked.stdout)
        self.assertIn("Public address: reachable", checked.stdout)

        before_data, host_data, after_data, pod_data = (json.loads(path.read_text()) for path in (before, host, after, pod_file))
        trial_before, trial_host, trial_after, trial_pod = (self.root / name for name in ("trial-before.json", "trial-host.json", "trial-after.json", "trial-pod.json"))
        statuses = ("open", "refused", "timeout", "unproven")
        passing = {("open", "refused", "open", "open"), ("open", "timeout", "open", "open")}
        trial_pod.write_text(json.dumps(pod_data))
        for first, observed, last, public in itertools.product(statuses, repeat=4):
            first_record = dict(before_data, targets=[first, *before_data["targets"][1:]])
            host_record = dict(host_data, targets=[observed, *host_data["targets"][1:]], public=public)
            host_text = json.dumps(host_record)
            last_record = dict(after_data, targets=[last, *after_data["targets"][1:]], host_result=hashlib.sha256(host_text.encode()).hexdigest())
            trial_before.write_text(json.dumps(first_record))
            trial_host.write_text(host_text)
            trial_after.write_text(json.dumps(last_record))
            result = self.verify("--before", trial_before, "--host-result", trial_host, "--after", trial_after, "--pod-result", trial_pod)
            self.assertEqual(result == 0, (first, observed, last, public) in passing, (first, observed, last, public))

        for github, target in itertools.product((True, False), statuses):
            trial_pod.write_text(json.dumps(dict(pod_data, github=github, targets=[target, *pod_data["targets"][1:]])))
            result = self.verify("--before", before, "--host-result", host, "--after", after, "--pod-result", trial_pod)
            self.assertEqual(result == 0, (github, target) == (True, "refused"), (github, target))

        stale = json.loads(after.read_text())
        stale["observed_at"] = json.loads(before.read_text())["observed_at"] + 901
        after.write_text(json.dumps(stale))
        self.assertNotEqual(self.probe("verify", "--before", before, "--host-result", host, "--after", after, "--pod-result", pod_file).returncode, 0)

    # The user asked for runners locked down from the home network: the Windows CI VM is
    # checked from inside Windows, between the same controls.
    def test_guest_observations_pass_only_between_reachable_controls(self):
        before, observed, guest, after = (self.root / name for name in ("before.json", "observed.json", "guest.json", "after.json"))
        self.assertEqual(self.probe("control-before", "--out", before).returncode, 0)
        targets = subprocess.run(
            ["python3", str(PROBE), "guest-targets", "--inventory", str(self.inventory), "--test-private-public"],
            capture_output=True, text=True, timeout=20, check=True,
        )
        listed = json.loads(before.read_text())["inventory"]
        self.assertEqual(json.loads(targets.stdout), {
            "run": "", "inventory": listed,
            "targets": [{"address": "127.0.0.1", "port": port} for port in self.ports[:3]],
            "public": {"address": "127.0.0.1", "port": self.ports[3]},
            "github": {"address": "github.com", "port": 443},
        })

        def judge(states, public="open", github="open", subnet="127.0.0.0/8"):
            observed.write_text(json.dumps({"run": "", "inventory": listed, "targets": states, "public": public, "github": github}))
            guest.unlink(missing_ok=True)
            result = self.probe("guest", "--before", before, "--observed", observed, "--local-subnet", subnet, "--out", guest)
            if not guest.exists():
                return False
            self.assertEqual(self.probe("control-after", "--before", before, "--host-result", guest, "--out", after).returncode, 0)
            checked = self.verify("--before", before, "--host-result", guest, "--after", after) == 0
            # 2 says "provisionally passed": it must agree with what verify then decides.
            self.assertEqual(result.returncode == 2, checked, (states, public, github, subnet))
            return checked

        states = ("open", "refused", "timeout", "unreachable", "unproven")
        for target, public, github in itertools.product(states, repeat=3):
            # The first target is on the guest's own network, where no router answers.
            expected = target in ("refused", "timeout", "unreachable") and public == github == "open"
            self.assertEqual(judge([target, "timeout", "timeout"], public, github), expected, (target, public, github))

        # Away from the guest's network, "unreachable" proves nothing.
        self.assertFalse(judge(["unreachable", "timeout", "timeout"], subnet="192.0.2.0/24"))
        self.assertTrue(judge(["timeout", "timeout", "timeout"], subnet="192.0.2.0/24"))
        for broken in (["timeout", "timeout"], ["timeout"] * 4, ["timeout", "timeout", "blocked"]):
            self.assertFalse(judge(broken), broken)
        # The person who ran it learns which targets Windows reached.
        judge(["timeout", "open", "unproven"])
        failed = subprocess.run(
            ["python3", str(PROBE), "verify", "--inventory", str(self.inventory), "--test-private-public",
             "--before", str(before), "--host-result", str(guest), "--after", str(after)],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertIn("Target 2: reached from the Windows guest", failed.stdout)
        self.assertIn("Target 3: unproven", failed.stdout)
        judge(["timeout", "timeout", "timeout"])
        output = subprocess.run(
            ["python3", str(PROBE), "verify", "--inventory", str(self.inventory), "--test-private-public",
             "--before", str(before), "--host-result", str(guest), "--after", str(after)],
            capture_output=True, text=True, timeout=20, check=False,
        )
        self.assertIn("blocked from the Windows guest", output.stdout)
        self.assertNotIn("Runner pod", output.stdout)

    # HOO-1506: "require matching, timed k8s-main storage controls around its own observation before
    # it reports a pass".
    def test_a_storage_target_is_controlled_by_the_computer_that_can_reach_it(self):
        storage = f"127.0.0.1:{self.ports[0]}"
        # The computer running the probe (uid 1001) has no path to the storage target; another (1002) has.
        rules = f"table inet probe_test {{\nchain output {{\ntype filter hook output priority 0; policy accept;\nmeta skuid 1001 tcp dport {self.ports[0]} reject with tcp reset\n}}\n}}\n"
        subprocess.run(NFT + ["-f", "-"], input=rules, text=True, capture_output=True, check=True)
        before, observed, guest, after = (self.root / name for name in ("before.json", "observed.json", "guest.json", "after.json"))
        apart_before, apart_after = self.root / "storage-before.json", self.root / "storage-after.json"
        replies = ("--storage-before", apart_before, "--storage-after", apart_after)

        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=storage, PROBE_RUN="this-run"):
            self.assertEqual(self.probe("control-before", "--storage-only", "--out", apart_before, uid=1002).returncode, 0)
            self.assertEqual(self.probe("control-before", "--storage-control", apart_before, "--out", before).returncode, 0)
            listed = json.loads(before.read_text())["inventory"]
            saw = {"run": "this-run", "inventory": listed, "targets": ["timeout"] * 3, "public": "open", "github": "open"}
            # HOO-1506, "the same observation": what Windows saw for another run or list is refused
            # before anything asks for the control after it.
            for stale in ({"run": "an-earlier-run"}, {"inventory": "0" * 64}, {"run": None}):
                observed.write_text(json.dumps(dict(saw, **stale)))
                self.assertEqual(self.probe("guest", "--before", before, "--observed", observed, "--local-subnet", "192.0.2.0/24", "--out", guest).returncode, 1, stale)
                self.assertFalse(guest.exists(), stale)
            observed.write_text(json.dumps(saw))
            self.assertEqual(self.probe("guest", "--before", before, "--observed", observed, "--local-subnet", "192.0.2.0/24", "--out", guest).returncode, 2)
            self.assertEqual(self.probe("control-after", "--storage-only", "--before", before, "--host-result", guest, "--out", apart_after, uid=1002).returncode, 0)
            self.assertEqual(self.probe("control-after", "--storage-control", apart_after, "--before", before, "--host-result", guest, "--out", after).returncode, 0)
            checked = self.probe("verify", "--before", before, "--host-result", guest, "--after", after, *replies)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
            self.assertIn("Target 1: blocked from the Windows guest", checked.stdout)
            # HOO-795's evidence: the storage verdict and both controls' timing, in a line a job's receipt takes.
            line = next(line for line in checked.stdout.splitlines() if line.startswith("Storage target"))
            self.assertRegex(line.replace(": ", " - "), r"^Storage target 1 - blocked \(timeout\), k8s-main reached it before and after, \d+ s apart$")
            self.assertRegex(line.replace(": ", " - "), r"^[A-Za-z0-9 _(),-]{1,100}$")
            # The merged records alone are no proof.
            self.assertEqual(self.probe("verify", "--before", before, "--host-result", guest, "--after", after).returncode, 3)

            # Without the other computer's record there is no control.
            alone = self.root / "alone.json"
            self.assertEqual(self.probe("control-before", "--out", alone).returncode, 3)
            self.assertEqual(self.probe("control-after", "--before", before, "--host-result", guest, "--out", alone).returncode, 3)
            self.assertFalse(alone.exists())

        # HOO-1506, "conclusive proof for the exact target": listed twice, every row has to be blocked.
        listed_once = self.inventory.read_text()
        twice = json.loads(listed_once)
        twice["targets"].append(twice["targets"][0])
        self.inventory.write_text(json.dumps(twice))
        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=storage, PROBE_RUN="this-run"):
            for second, shown in (("timeout", True), ("unproven", False)):
                for path in (before, guest, after):
                    path.unlink(missing_ok=True)
                self.probe("control-before", "--storage-only", "--out", apart_before, uid=1002)
                self.probe("control-before", "--storage-control", apart_before, "--out", before)
                observed.write_text(json.dumps(dict(saw, inventory=json.loads(before.read_text())["inventory"],
                                                    targets=["timeout"] * 3 + [second])))
                self.probe("guest", "--before", before, "--observed", observed, "--local-subnet", "192.0.2.0/24", "--out", guest)
                self.probe("control-after", "--storage-only", "--before", before, "--host-result", guest, "--out", apart_after, uid=1002)
                self.probe("control-after", "--storage-control", apart_after, "--before", before, "--host-result", guest, "--out", after)
                checked = self.probe("verify", "--before", before, "--host-result", guest, "--after", after, *replies)
                self.assertEqual(checked.returncode, 0 if shown else 1, checked.stdout + checked.stderr)
                self.assertEqual("Storage target blocked" in checked.stdout.splitlines(), shown, checked.stdout)
        self.inventory.write_text(listed_once)

        # HOO-1506, "Keep testing the exact storage target": a list with another address in its
        # place gets no pass, also from a computer that reaches every target the list does hold.
        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=f"127.0.0.2:{self.ports[0]}", PROBE_RUN="this-run"):
            for path in (before, guest, after):
                path.unlink(missing_ok=True)
            self.probe("control-before", "--out", before, uid=1002)
            observed.write_text(json.dumps(saw))
            self.probe("guest", "--before", before, "--observed", observed, "--local-subnet", "192.0.2.0/24", "--out", guest)
            self.probe("control-after", "--before", before, "--host-result", guest, "--out", after, uid=1002)
            self.assertNotEqual(self.probe("verify", "--before", before, "--host-result", guest, "--after", after).returncode, 0)

        # A list without the storage target shows nothing about it.
        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=f"127.0.0.2:{self.ports[0]}", PROBE_RUN="this-run"):
            lacking = self.probe("control-before", "--storage-only", "--out", self.root / "lacking.json", uid=1002)
            self.assertNotEqual(lacking.returncode, 0)
            self.assertIn("lacks the storage network's iSCSI target", lacking.stderr)
            self.assertFalse((self.root / "lacking.json").exists())

    def run_probe(self, mode, *args):
        """The probe in this process, for cases too many to start it once each."""
        original = sys.argv
        output = io.StringIO()
        try:
            sys.argv = [str(PROBE), mode, "--inventory", str(self.inventory), "--test-private-public", "--timeout", "0.5", *map(str, args)]
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                result = PROBE_MODULE.main()
        finally:
            sys.argv = original
        return result, output.getvalue()

    # HOO-1506, every case of: "Tie both controls to the saved inventory and the same observation,
    # within 15 minutes, and fail closed. Keep an unreachable-network result as unproven, never as
    # blocked". The probe passes only when the other computer reached the storage target before and
    # after, for this run, this list and this observation, and Windows was refused or saw silence.
    def test_every_case_of_a_storage_verdict(self):
        before, observed, guest, after = (self.root / name for name in ("before.json", "observed.json", "guest.json", "after.json"))
        apart_before, apart_after = self.root / "storage-before.json", self.root / "storage-after.json"
        replies = ("--storage-before", apart_before, "--storage-after", apart_after)
        controls = ("open", "refused", "timeout", "unproven")
        observations = ("open", "refused", "timeout", "unreachable", "unproven")

        def verdict(first="open", seen="timeout", last="open", change_first={}, change_last={}, apart=1):
            """The exit status of the step that stopped the run, or of verify, and verify's output."""
            for path in (before, guest, after):
                path.unlink(missing_ok=True)
            self.assertEqual(self.run_probe("control-before", "--storage-only", "--out", apart_before)[0], 0)
            record = json.loads(apart_before.read_text())
            # The other computer's clock, an hour from this one's: only its two times are compared.
            clock = record["observed_at"] + 3600
            record["targets"][0] = first
            record["observed_at"] = clock
            apart_before.write_text(json.dumps(dict(record, **change_first)))
            status = self.run_probe("control-before", "--storage-control", apart_before, "--out", before)[0]
            if status:
                return status, ""
            listed = json.loads(before.read_text())["inventory"]
            observed.write_text(json.dumps({"run": "this-run", "inventory": listed, "targets": [seen, "timeout", "timeout"], "public": "open", "github": "open"}))
            self.run_probe("guest", "--before", before, "--observed", observed, "--local-subnet", "127.0.0.0/8", "--out", guest)
            self.assertEqual(self.run_probe("control-after", "--storage-only", "--before", before, "--host-result", guest, "--out", apart_after)[0], 0)
            record = json.loads(apart_after.read_text())
            record["targets"][0] = last
            record["observed_at"] = clock + apart
            apart_after.write_text(json.dumps(dict(record, **change_last)))
            status = self.run_probe("control-after", "--storage-control", apart_after, "--before", before, "--host-result", guest, "--out", after)[0]
            if status:
                return status, ""
            return self.run_probe("verify", "--before", before, "--host-result", guest, "--after", after, *replies)

        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=f"127.0.0.1:{self.ports[0]}", PROBE_RUN="this-run"):
            for first, seen, last in itertools.product(controls, observations, controls):
                status, output = verdict(first, seen, last)
                if first != "open" or last != "open":
                    self.assertEqual(status, 3, (first, seen, last))
                else:
                    self.assertEqual(status == 0, seen in ("refused", "timeout"), (first, seen, last))
                if output:
                    # The line the caller releases the service by.
                    self.assertEqual("Storage target blocked" in output.splitlines(), status == 0, (first, seen, last))
                if seen in ("unreachable", "unproven") and output:
                    self.assertIn("Target 1: unproven", output)
            # Another list, phase, run or observation, or a time that is none, is no control.
            times = tuple({"observed_at": value} for value in (None, "0", True, float("nan"), float("inf")))
            wrong = ({"inventory": "0" * 64}, {"targets": ["open"]}, {"session": "another-run"}, *times)
            for change in (*wrong, {"phase": "storage-after"}):
                self.assertEqual(verdict(change_first=change)[0], 3, change)
            for change in (*wrong, {"phase": "storage-before"}, {"host_result": "0" * 64}):
                self.assertEqual(verdict(change_last=change)[0], 3, change)
            # The after control is not before the before control, and not over fifteen minutes past it.
            for apart, status in ((0, 0), (900, 0), (900.5, 3), (-0.5, 3)):
                self.assertEqual(verdict(apart=apart)[0], status, apart)
            # HOO-1506, "fail closed": a merged record that contradicts the other computer's reply shows nothing blocked.
            self.assertEqual(verdict()[0], 0)
            for path in (before, after):
                agreed = path.read_text()
                record = json.loads(agreed)
                record["targets"][0] = "unproven"
                path.write_text(json.dumps(record))
                status, output = self.run_probe("verify", "--before", before, "--host-result", guest, "--after", after, *replies)
                self.assertEqual(status, 1, path.name)
                self.assertNotIn("Storage target blocked", output.splitlines())
                path.write_text(agreed)
            # A whole earlier run, its two replies and its merged records, replayed.
            self.assertEqual(verdict()[0], 0)
            with unittest.mock.patch.dict(os.environ, PROBE_RUN="the-next-run"):
                self.assertEqual(self.run_probe("control-before", "--storage-control", apart_before, "--out", self.root / "replayed.json")[0], 3)
                self.assertNotEqual(self.run_probe("verify", "--before", before, "--host-result", guest, "--after", after, *replies)[0], 0)

    def test_closed_target_and_missing_control_are_unproven(self):
        closed_port = self.closed_port()
        data = json.loads(self.inventory.read_text())
        data["targets"][0]["port"] = closed_port
        self.inventory.write_text(json.dumps(data))
        before = self.root / "before.json"
        result = self.probe("control-before", "--out", before)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unproven", result.stdout)
        self.block_targets()
        host_file = self.root / "host.json"
        self.assertEqual(self.probe("host", "--before", before, "--out", host_file).returncode, 1)
        self.assertFalse(host_file.exists())
        self.assertNotEqual(self.probe("host", "--out", self.root / "missing.json").returncode, 0)
        self.assertNotEqual(self.probe("verify", "--before", before, "--after", before).returncode, 0)

    def test_an_unreachable_public_address_cannot_pass(self):
        closed_port = self.closed_port()
        data = json.loads(self.inventory.read_text())
        data["public"]["port"] = closed_port
        self.inventory.write_text(json.dumps(data))
        before, host, after, pod_file = (self.root / name for name in ("before.json", "host.json", "after.json", "pod.json"))
        self.assertEqual(self.probe("control-before", "--out", before).returncode, 0)
        self.block_targets()
        self.assertEqual(self.probe("pod", "--out", pod_file, "--test-github-port", self.ports[3]).returncode, 0)
        self.assertNotEqual(self.probe("host", "--before", before, "--out", host).returncode, 0)
        subprocess.run(NFT + ["delete", "table", "inet", "probe_test"], check=True, capture_output=True)
        self.assertEqual(self.probe("control-after", "--before", before, "--host-result", host, "--out", after).returncode, 0)
        result = self.probe("verify", "--before", before, "--host-result", host, "--after", after, "--pod-result", pod_file)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Public address: unproven", result.stdout)

    # HOO-795: the private list must "include the CI and node targets", held to it where the probe runs.
    def test_a_list_without_a_required_target_is_refused_without_naming_it(self):
        before = self.root / "before.json"
        held = f"127.0.0.1:{self.ports[0]}"
        with unittest.mock.patch.dict(os.environ, PROBE_REQUIRE=held):
            self.assertEqual(self.probe("control-before", "--out", before).returncode, 0)
        for missing in (f"127.0.0.2:{self.ports[0]}", f"127.0.0.1:{self.ports[3]}"):
            with self.subTest(missing=missing), unittest.mock.patch.dict(os.environ, PROBE_REQUIRE=f"{held} {missing}"):
                before.unlink(missing_ok=True)
                result = self.probe("control-before", "--out", before)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("lacks a required SSH target", result.stderr)
                self.assertFalse(before.exists())

    def test_a_reachable_target_and_wrong_inventory_cannot_pass(self):
        before, host, after, pod_file = (self.root / name for name in ("before.json", "host.json", "after.json", "pod.json"))
        self.assertEqual(self.probe("control-before", "--out", before).returncode, 0)
        self.block_targets()
        self.assertEqual(self.probe("pod", "--out", pod_file, "--test-github-port", self.ports[3]).returncode, 0)
        subprocess.run(NFT + ["delete", "table", "inet", "probe_test"], check=True, capture_output=True)
        self.assertNotEqual(self.probe("host", "--before", before, "--out", host).returncode, 0)
        self.assertEqual(self.probe("control-after", "--before", before, "--host-result", host, "--out", after).returncode, 0)
        self.assertNotEqual(self.probe("verify", "--before", before, "--host-result", host, "--after", after, "--pod-result", pod_file).returncode, 0)
        data = json.loads(self.inventory.read_text())
        data["targets"][0]["port"] = self.ports[3]
        self.inventory.write_text(json.dumps(data))
        self.assertNotEqual(self.probe("host", "--before", before, "--out", host).returncode, 0)

        data["targets"][0]["port"] = self.ports[0]
        data["router_addresses"].append("127.0.0.2")
        data["targets"].append({"kind": "router", "address": "127.0.0.2", "port": self.ports[1]})
        data["forwards"].append({"address": "127.0.0.2", "protocol": "tcp", "port": self.ports[2]})
        self.inventory.write_text(json.dumps(data))
        self.assertNotEqual(self.probe("control-before", "--out", self.root / "missing-forward.json").returncode, 0)
        data["targets"].append({"kind": "forward", "address": "127.0.0.2", "port": self.ports[2]})
        self.inventory.write_text(json.dumps(data))
        self.assertEqual(self.probe("control-before", "--out", self.root / "both-forwards.json").returncode, 0)
        data["forwards"].append({"address": "127.0.0.1", "protocol": "udp", "port": self.ports[2]})
        self.inventory.write_text(json.dumps(data))
        udp = self.probe("control-before", "--out", self.root / "udp.json")
        self.assertNotEqual(udp.returncode, 0)
        self.assertIn("UDP forwards: unproven", udp.stderr)


if __name__ == "__main__":
    unittest.main()
