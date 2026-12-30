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
        self.assertEqual(json.loads(targets.stdout), {
            "targets": [{"address": "127.0.0.1", "port": port} for port in self.ports[:3]],
            "public": {"address": "127.0.0.1", "port": self.ports[3]},
            "github": {"address": "github.com", "port": 443},
        })

        def judge(states, public="open", github="open", subnet="127.0.0.0/8"):
            observed.write_text(json.dumps({"targets": states, "public": public, "github": github}))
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

        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=storage):
            self.assertEqual(self.probe("control-before", "--storage-only", "--out", apart_before, uid=1002).returncode, 0)
            self.assertEqual(self.probe("control-before", "--storage-control", apart_before, "--out", before).returncode, 0)
            observed.write_text(json.dumps({"targets": ["timeout"] * 3, "public": "open", "github": "open"}))
            self.assertEqual(self.probe("guest", "--before", before, "--observed", observed, "--local-subnet", "192.0.2.0/24", "--out", guest).returncode, 2)
            self.assertEqual(self.probe("control-after", "--storage-only", "--before", before, "--host-result", guest, "--out", apart_after, uid=1002).returncode, 0)
            self.assertEqual(self.probe("control-after", "--storage-control", apart_after, "--before", before, "--host-result", guest, "--out", after).returncode, 0)
            checked = self.probe("verify", "--before", before, "--host-result", guest, "--after", after)
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)
            self.assertIn("Target 1: blocked from the Windows guest", checked.stdout)

            # Without the other computer's record there is no control.
            alone = self.root / "alone.json"
            self.assertNotEqual(self.probe("control-before", "--out", alone).returncode, 0)
            self.assertNotEqual(self.probe("control-after", "--before", before, "--host-result", guest, "--out", alone).returncode, 0)
            self.assertFalse(alone.exists())

        # A list without the storage target shows nothing about it.
        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=f"127.0.0.2:{self.ports[0]}"):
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
    # after, for this list and this observation, and Windows was refused or saw silence.
    def test_every_case_of_a_storage_verdict(self):
        before, observed, guest, after = (self.root / name for name in ("before.json", "observed.json", "guest.json", "after.json"))
        apart_before, apart_after = self.root / "storage-before.json", self.root / "storage-after.json"
        controls = ("open", "refused", "timeout", "unproven")
        observations = ("open", "refused", "timeout", "unreachable", "unproven")

        def verdict(first="open", seen="timeout", last="open", change_first={}, change_last={}, age_first=0, age_last=0):
            for path in (before, guest, after):
                path.unlink(missing_ok=True)
            self.assertEqual(self.run_probe("control-before", "--storage-only", "--out", apart_before)[0], 0)
            record = json.loads(apart_before.read_text())
            now = record["observed_at"]
            record["targets"][0] = first
            record["observed_at"] = now + age_first
            apart_before.write_text(json.dumps(dict(record, **change_first)))
            if self.run_probe("control-before", "--storage-control", apart_before, "--out", before)[0]:
                return False, ""
            observed.write_text(json.dumps({"targets": [seen, "timeout", "timeout"], "public": "open", "github": "open"}))
            self.run_probe("guest", "--before", before, "--observed", observed, "--local-subnet", "192.0.2.0/24", "--out", guest)
            self.assertEqual(self.run_probe("control-after", "--storage-only", "--before", before, "--host-result", guest, "--out", apart_after)[0], 0)
            record = json.loads(apart_after.read_text())
            record["targets"][0] = last
            record["observed_at"] = now + age_last
            apart_after.write_text(json.dumps(dict(record, **change_last)))
            if self.run_probe("control-after", "--storage-control", apart_after, "--before", before, "--host-result", guest, "--out", after)[0]:
                return False, ""
            result, output = self.run_probe("verify", "--before", before, "--host-result", guest, "--after", after)
            return result == 0, output

        with unittest.mock.patch.dict(os.environ, PROBE_STORAGE=f"127.0.0.1:{self.ports[0]}"):
            for first, seen, last in itertools.product(controls, observations, controls):
                passed, output = verdict(first, seen, last)
                self.assertEqual(passed, first == last == "open" and seen in ("refused", "timeout"), (first, seen, last))
                if seen in ("unreachable", "unproven") and output:
                    self.assertIn("Target 1: unproven", output)
            # Another list, phase, run or observation, or no time, is no control.
            wrong = ({"inventory": "0" * 64}, {"observed_at": None}, {"targets": ["open"]})
            for change in (*wrong, {"phase": "storage-after"}):
                self.assertFalse(verdict(change_first=change)[0], change)
            for change in (*wrong, {"phase": "storage-before"}, {"session": "another"}, {"host_result": "0" * 64}):
                self.assertFalse(verdict(change_last=change)[0], change)
            # Both controls count towards the fifteen minutes, whichever computer's clock is ahead.
            for age_first, age_last, passes in ((-890, 0, True), (-901, 0, False), (0, 890, True), (0, 901, False), (-600, 600, False), (3600, 0, True), (0, -3600, True)):
                self.assertEqual(verdict(age_first=age_first, age_last=age_last)[0], passes, (age_first, age_last))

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
