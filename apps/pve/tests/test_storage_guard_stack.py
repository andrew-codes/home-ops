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


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class StorageGuardStackTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.work = tempfile.TemporaryDirectory()
        cls.containers = []
        work = pathlib.Path(cls.work.name)
        work.chmod(0o755)
        with open(VMRULE) as source:
            rules = subprocess.run(["docker", "run", "--rm", "-i", YQ_IMAGE, '{"groups": .spec.groups}'],
                                   stdin=source, capture_output=True, text=True, check=True).stdout
        (work / "rules.yaml").write_text(rules)
        cls.vm_port, cls.alert_port, cls.receiver_port = free_port(), free_port(), free_port()
        cls.start("vm", VM_IMAGE, ["-httpListenAddr=127.0.0.1:%d" % cls.vm_port, "-storageDataPath=/data",
                                   "-retentionPeriod=1d", "-search.latencyOffset=0s"])
        cls.alerts = []
        alerts = cls.alerts

        class Receiver(http.server.BaseHTTPRequestHandler):
            def do_POST(handler):
                body = handler.rfile.read(int(handler.headers["Content-Length"]))
                alerts.extend(json.loads(body))
                handler.send_response(200)
                handler.end_headers()
                handler.wfile.write(b"{}")

            def log_message(handler, *args):
                pass
        cls.receiver = http.server.HTTPServer(("127.0.0.1", cls.receiver_port), Receiver)
        threading.Thread(target=cls.receiver.serve_forever, daemon=True).start()
        cls.wait_for(lambda: cls.up(cls.vm_port, "/health"), "VictoriaMetrics")

    @classmethod
    def start(cls, name, image, args, mounts=()):
        container = "sg-test-%s-%s" % (name, uuid.uuid4().hex[:8])
        command = ["docker", "run", "-d", "--rm", "--name", container, "--network", "host"]
        for mount in mounts:
            command += ["-v", mount]
        subprocess.run(command + [image] + args, capture_output=True, text=True, check=True)
        cls.containers.append(container)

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

    @classmethod
    def tearDownClass(cls):
        cls.receiver.shutdown()
        cls.receiver.server_close()
        for container in cls.containers:
            subprocess.run(["docker", "stop", "-t", "2", container], capture_output=True)
        cls.work.cleanup()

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
                   ["-rule=/work/rules.yaml", "-datasource.url=http://127.0.0.1:%d" % self.vm_port,
                    "-notifier.url=http://127.0.0.1:%d" % self.receiver_port, "-evaluationInterval=5s",
                    "-httpListenAddr=127.0.0.1:%d" % self.alert_port],
                   mounts=["%s:/work:ro" % self.work.name])
        self.wait_for(lambda: len({a["labels"].get("repair") for a in self.alerts
                                   if a["labels"]["alertname"] == "PVEStoragePortRepaired"}) == 2,
                      "two PVEStoragePortRepaired alerts at the receiver")
        repairs = {a["labels"]["repair"] for a in self.alerts if a["labels"]["alertname"] == "PVEStoragePortRepaired"}
        self.assertEqual(len(repairs), 2)
        self.assertFalse([a for a in self.alerts if a["labels"]["alertname"] == "PVEStorageGuardSilent"])


if __name__ == "__main__":
    unittest.main()
