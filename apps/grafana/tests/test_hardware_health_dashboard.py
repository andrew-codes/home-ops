"""Runs the Hardware health dashboard's pve NVMe reports query in VictoriaMetrics. Needs docker."""

import itertools
import json
import re
import subprocess
import time
import unittest
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/hardware-health.json"
VMSINGLE = ROOT / "deployments/base/metrics/vmsingle.yaml"

HEARTBEAT = "nvme_health_push_timestamp_seconds"
# The nvme-health timer of each Proxmox VE node pushes every 5 minutes.
EVERY = 300
DAY = 86400
# The panel keeps a node for 7 days after its last push.
KEPT_FOR = 7 * DAY
# Seconds from a node's last push to the reading, or None for a node that never pushed.
# The cases stay a minute off the 7 day edge: which side of it a push lands on
# changes nothing a person reads on the panel.
HISTORIES = {
    "pushing": 120,
    "stopped 10 minutes ago": 600,
    "stopped 41 minutes ago": 41 * 60,
    "stopped 3 days ago": 3 * DAY,
    "stopped just inside 7 days ago": KEPT_FOR - 60,
    "stopped just outside 7 days ago": KEPT_FOR + 60,
    "never pushed": None,
}
NODES = ("pve-next", "second-node", "third-node")
# Each case is read 8 days after the one before, so no reading sees the pushes of
# another case, and early enough that the last case is in the past.
CASE_EVERY = 8 * DAY
FIRST_READING = 1_400_000_000


def panel_query(title):
    (panel,) = [p for p in json.loads(DASHBOARD.read_text())["panels"] if p["title"] == title]
    (target,) = panel["targets"]
    return target["expr"]


class Store:
    """A VictoriaMetrics of the version and query limits that run in the cluster."""

    def __init__(self):
        settings = VMSINGLE.read_text()
        version = re.search(r"^    tag: (v\S+)$", settings, re.M)[1]
        limits = [f"-{name}={value}" for name, value in re.findall(r'^    (search\.\w+): "?([^"\n]+)"?$', settings, re.M)]
        self.container = subprocess.run(
            ["docker", "run", "-d", "--rm", "-p", "127.0.0.1::8428", f"victoriametrics/victoria-metrics:{version}",
             "-retentionPeriod=100y", "-search.latencyOffset=0s", "-search.disableAutoCacheReset", *limits],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        port = subprocess.run(["docker", "port", self.container, "8428"], capture_output=True, text=True,
                              check=True).stdout.rsplit(":", 1)[1].strip()
        self.url = f"http://127.0.0.1:{port}"
        deadline = time.monotonic() + 30
        while True:
            try:
                urllib.request.urlopen(f"{self.url}/health", timeout=1)
                return
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.1)

    def stop(self):
        subprocess.run(["docker", "stop", "-t", "1", self.container], capture_output=True, check=True)

    def push(self, lines):
        """Writes through the endpoint the nvme-health timer posts to, with each push's own time."""
        urllib.request.urlopen(f"{self.url}/api/v1/import/prometheus", "\n".join(lines).encode(), timeout=60)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)

    def instant(self, expr, when):
        """What a stat panel's instant query reads at when, by the host label of each value."""
        url = f"{self.url}/api/v1/query?{urllib.parse.urlencode({'query': expr, 'time': when})}"
        with urllib.request.urlopen(url, timeout=60) as response:
            result = json.load(response)["data"]["result"]
        return {series["metric"].get("host"): float(series["value"][1]) for series in result}


class NVMeReportAge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_each_node_shows_the_age_of_its_own_last_push(self):
        """Every push history of three nodes: each node that pushed in the last 7 days
        shows the seconds since its own last push, whatever the others do, and a node
        that has not pushed for 7 days or never pushed shows nothing."""
        cases = list(itertools.product(HISTORIES, repeat=len(NODES)))
        lines, readings = [], []
        for number, histories in enumerate(cases):
            reading = FIRST_READING + number * CASE_EVERY
            expected = {}
            for node, history in zip(NODES, histories):
                age = HISTORIES[history]
                if age is None:
                    continue
                # The hour of pushes before the timer stopped, as it pushes them.
                last = reading - age
                for pushed in range(last - 3600, last + 1, EVERY):
                    lines.append(f'{HEARTBEAT}{{host="{node}"}} {pushed} {pushed * 1000}')
                if age <= KEPT_FOR:
                    expected[node] = float(age)
            readings.append((dict(zip(NODES, histories)), reading, expected))
        self.store.push(lines)

        query = panel_query("pve NVMe reports")
        wrong = []
        for histories, reading, expected in readings:
            shown = self.store.instant(query, reading)
            if shown != expected:
                wrong.append(f"{histories}: expected {expected}, got {shown}")
        if wrong:
            self.fail(f"{len(wrong)} of {len(readings)} cases differ:\n" + "\n".join(wrong[:10]))


if __name__ == "__main__":
    unittest.main()
