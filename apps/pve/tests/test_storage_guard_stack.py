"""The storage guard's metrics through a disposable VictoriaMetrics and vmalert, in docker.

Intent (the second review of the storage port repair): a repair must reach the warning
receiver as its own alert, also when two repairs happen while the metrics store cannot be
reached. The guard's real `run` command pushes into a throwaway VictoriaMetrics, a
throwaway vmalert evaluates the real rules from deployments/production/alerting/pve-vmrules.yaml
against it, and a local HTTP server stands in for Alertmanager and records what it is sent.

What this cannot show: the physical I226-V falling off a real bus, the time from loss to
iSCSI recovery, or the real alert receivers. Those stay unproven until the guard runs on
the host.
"""

import contextlib
import http.server
import io
import json
import pathlib
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
import uuid
from unittest import mock

from fake_storage_sysfs import FakeHost, guard_module

ROOT = pathlib.Path(__file__).resolve().parents[1]
VMRULE = ROOT.parent.parent / "deployments" / "production" / "alerting" / "pve-vmrules.yaml"
VM_IMAGE = "victoriametrics/victoria-metrics:v1.156.0"
VMALERT_IMAGE = "victoriametrics/vmalert:v1.156.0"
YQ_IMAGE = "mikefarah/yq:4.54.3"
# Keep in step with apps/alerting/scripts/test-alertmanager.sh.
ALERTMANAGER_IMAGE = "prom/alertmanager:v0.34.1"
ALERTMANAGER = ROOT.parent.parent / "deployments" / "base" / "alerting" / "vmalertmanager.yaml"


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def docker_works():
    try:
        return subprocess.run(["docker", "info"], capture_output=True, timeout=20).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


@unittest.skipUnless(docker_works(), "docker is not available")
class StorageGuardStackTest(unittest.TestCase):
    # Containers sit on their own docker network, never the host's: the metrics store is
    # published on loopback only, vmalert reaches it by name, and the receiver (a plain
    # server in this process) listens on the network's gateway address only, so no other
    # machine can reach it and the test needs no host networking.
    @classmethod
    def setUpClass(cls):
        cls.work = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.work.cleanup)
        work = pathlib.Path(cls.work.name)
        work.chmod(0o755)
        with open(VMRULE) as source:
            rules = subprocess.run(["docker", "run", "--rm", "-i", YQ_IMAGE, '{"groups": .spec.groups}'],
                                   stdin=source, capture_output=True, text=True, check=True).stdout
        (work / "rules.yaml").write_text(rules)
        cls.suffix = uuid.uuid4().hex[:8]
        with open(ALERTMANAGER) as source:
            config = subprocess.run(["docker", "run", "--rm", "-i", YQ_IMAGE, ".spec.configRawYaml"],
                                    stdin=source, capture_output=True, text=True, check=True).stdout
        (work / "alertmanager.template.yaml").write_text(config)
        cls.network = "sg-test-net-" + cls.suffix
        subprocess.run(["docker", "network", "create", cls.network], capture_output=True, text=True, check=True)
        cls.addClassCleanup(subprocess.run, ["docker", "network", "rm", cls.network], capture_output=True)
        cls.notifications = []
        notifications = cls.notifications

        class Receiver(http.server.BaseHTTPRequestHandler):
            def do_POST(handler):
                body = handler.rfile.read(int(handler.headers["Content-Length"]))
                notifications.append(json.loads(body))
                handler.send_response(200)
                handler.end_headers()
                handler.wfile.write(b"{}")

            def log_message(handler, *args):
                pass
        gateway = subprocess.run(["docker", "network", "inspect", "-f", "{{(index .IPAM.Config 0).Gateway}}", cls.network],
                                 capture_output=True, text=True, check=True).stdout.strip()
        try:
            cls.receiver = http.server.HTTPServer((gateway, 0), Receiver)
        except OSError as error:
            # Docker Desktop's gateway address is not an address of this machine.
            raise unittest.SkipTest("the docker network gateway cannot be bound here: %s" % error)
        cls.receiver_host = gateway
        cls.receiver_port = cls.receiver.server_address[1]
        threading.Thread(target=cls.receiver.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.receiver.server_close)
        cls.addClassCleanup(cls.receiver.shutdown)
        # The real routes and grouping, with every receiver replaced by a webhook to this process.
        receivers = ", ".join('{"name": "%s", "webhook_configs": [{"url": "http://%s:%d/"}]}' % (name, gateway, cls.receiver_port)
                              for name in ("home-assistant", "healthchecks", "jira-incidents"))
        with open(work / "alertmanager.template.yaml") as source:
            rendered = subprocess.run(["docker", "run", "--rm", "-i", YQ_IMAGE, "del(.global) | .receivers = [%s]" % receivers],
                                      stdin=source, capture_output=True, text=True, check=True).stdout
        (work / "alertmanager.yaml").write_text(rendered)
        cls.start("am", ALERTMANAGER_IMAGE, ["--config.file=/work/alertmanager.yaml", "--storage.path=/tmp/am"],
                  mounts=["%s:/work:ro" % cls.work.name])
        cls.vm_port = free_port()
        cls.start("vm", VM_IMAGE, ["-storageDataPath=/data", "-retentionPeriod=1d", "-search.latencyOffset=0s"],
                  publish="127.0.0.1:%d:8428" % cls.vm_port)
        cls.wait_for(lambda: cls.up(cls.vm_port, "/health"), "VictoriaMetrics")

    @classmethod
    def start(cls, name, image, args, mounts=(), publish=None):
        container = "sg-test-%s-%s" % (name, cls.suffix)
        command = ["docker", "run", "-d", "--rm", "--name", container, "--network", cls.network]
        if publish:
            command += ["-p", publish]
        for mount in mounts:
            command += ["-v", mount]
        # Registered before the start is checked: a container that half-started is stopped too.
        cls.addClassCleanup(subprocess.run, ["docker", "rm", "-f", container], capture_output=True)
        subprocess.run(command + [image] + args, capture_output=True, text=True, check=True)
        return container

    @classmethod
    def up(cls, port, path):
        try:
            with urllib.request.urlopen("http://127.0.0.1:%d%s" % (port, path), timeout=2):
                return True
        except OSError:
            return False

    @staticmethod
    def wait_for(condition, what, seconds=90):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if condition():
                return
            time.sleep(1)
        raise AssertionError("timed out waiting for " + what)

    def repair(self, host, state_dir, url):
        host.fall_off()
        host.clock += 700
        with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(guard_module, "Host", lambda root: host):
            guard_module.main(["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", state_dir,
                               "--sys-root", str(host.sys_dir), "run", url])

    def query(self, expression):
        url = "http://127.0.0.1:%d/api/v1/query?query=%s" % (self.vm_port, urllib.request.quote(expression))
        with urllib.request.urlopen(url, timeout=5) as response:
            return json.load(response)["data"]["result"]

    def test_two_repairs_during_a_metrics_outage_each_reach_the_receiver_as_an_alert(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            host = FakeHost(root)
            host.clock = int(time.time()) - 1500  # repairs 700 s apart, both inside the 30 minute event window
            host.log("kernel noise")
            state_dir = str(root / "state")
            dead = "http://127.0.0.1:%d/api/v1/import/prometheus" % free_port()
            live = "http://127.0.0.1:%d/api/v1/import/prometheus" % self.vm_port
            with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(guard_module, "Host", lambda r: host):
                guard_module.main(["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", state_dir,
                                   "--sys-root", str(host.sys_dir), "run", dead])
            self.repair(host, state_dir, dead)
            self.repair(host, state_dir, dead)
            host.clock = int(time.time())
            with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(guard_module, "Host", lambda r: host):
                guard_module.main(["--nic", "nic1", "--bridge", "vmbr1", "--state-dir", state_dir,
                                   "--sys-root", str(host.sys_dir), "run", live])
        self.wait_for(lambda: len(self.query("storage_guard_repair_event")) == 2, "both repair events in VictoriaMetrics")
        self.assertEqual(len(self.query("storage_guard_heartbeat_timestamp_seconds")), 1)
        self.start("vmalert", VMALERT_IMAGE,
                   ["-rule=/work/rules.yaml", "-datasource.url=http://sg-test-vm-%s:8428" % self.suffix,
                    "-remoteWrite.url=http://sg-test-vm-%s:8428" % self.suffix,
                    "-notifier.url=http://sg-test-am-%s:9093" % self.suffix, "-evaluationInterval=5s"],
                   mounts=["%s:/work:ro" % self.work.name])
        def pushes():
            return [[a["labels"] for a in n["alerts"]] for n in self.notifications]
        # Alertmanager waits 30 seconds before its first notification for a group.
        self.wait_for(lambda: sum(len(p) for p in pushes() if p and p[0]["alertname"] == "PVEStoragePortRepaired") >= 2,
                      "the repair alerts at the receiver", seconds=120)
        repair_pushes = [p for p in pushes() if p and p[0]["alertname"] == "PVEStoragePortRepaired"]
        # Each repair is its own notification, not one list of both.
        self.assertEqual([len(p) for p in repair_pushes], [1, 1])
        self.assertEqual(len({p[0]["repair"] for p in repair_pushes}), 2)
        self.assertFalse([p for p in pushes() if any(l["alertname"] == "PVEStorageGuardSilent" for l in p)])
        self.wait_for(lambda: self.query("pve:storage_guard_reported"), "the reported marker written by vmalert")


if __name__ == "__main__":
    unittest.main()
