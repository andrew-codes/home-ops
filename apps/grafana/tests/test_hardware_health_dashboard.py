"""Runs the Hardware health dashboard's pve NVMe reports queries in VictoriaMetrics. Needs docker."""

import concurrent.futures
import itertools
import json
import unittest
import urllib.request
from pathlib import Path

from victoria_metrics import VictoriaMetrics

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/hardware-health.json"

HEARTBEAT = "nvme_health_push_timestamp_seconds"
# One series per monitored node, written by vmalert from the pve-expected-nodes rules every 30
# seconds (deployments/production/pve-expected-nodes, deployments/base/alerting/vmalert.yaml).
MEMBERSHIP = "pve:expected_node"
RECORDED_EVERY = 30
# The nvme-health timer of each Proxmox VE node pushes every 5 minutes.
EVERY = 300
DAY = 86400
# The panel shows a node's age for 7 days after its last push.
KEPT_FOR = 7 * DAY
# What a monitored node shows once it has no age to show.
NO_RECENT_PUSH = "none in 7 days"
# Seconds from a node's last push to the reading, or None for a node that never pushed.
# A node's age leaves the panel at the 7 day edge, so two cases sit a minute either
# side of it. A push exactly on the edge would test which end of its window
# VictoriaMetrics includes, not the panel.
HISTORIES = {
    "pushing": 120,
    "stopped 10 minutes ago": 600,
    "stopped 41 minutes ago": 41 * 60,
    "stopped 3 days ago": 3 * DAY,
    "stopped just inside 7 days ago": KEPT_FOR - 60,
    "stopped just outside 7 days ago": KEPT_FOR + 60,
    "never pushed": None,
}
STATES = list(itertools.product(HISTORIES, ("monitored", "not monitored")))
NODES = ("pve-next", "second-node", "third-node")
# The pushes of a case start an hour before its oldest last push, so each case is read
# 7 days and 2 hours after the one before: no reading sees the pushes of another case.
# VictoriaMetrics takes an imported timestamp below 2^31 for seconds, not milliseconds,
# so the first pushes come after that many milliseconds, and the last reading, 53 years
# on, is still in the past.
CASE_EVERY = KEPT_FOR + 2 * 3600
FIRST_READING = 40 * DAY


def panel(title):
    (found,) = [p for p in json.loads(DASHBOARD.read_text())["panels"] if p["title"] == title]
    return found


def mapped_text(panel, ref_id, value):
    """The text a value of the query ref_id shows, by the value mappings of its override."""
    for override in panel["fieldConfig"]["overrides"]:
        if override["matcher"] == {"id": "byFrameRefID", "options": ref_id}:
            for prop in override["properties"]:
                if prop["id"] == "mappings":
                    for mapping in prop["value"]:
                        if mapping["type"] == "value" and format(value, "g") in mapping["options"]:
                            return mapping["options"][format(value, "g")]["text"]
    return value


class Store(VictoriaMetrics):
    def push(self, lines):
        """Writes through the endpoint the nvme-health timer posts to, with each push's own time."""
        urllib.request.urlopen(f"{self.url}/api/v1/import/prometheus", "\n".join(lines).encode(), timeout=60)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)

    def instant(self, expr, when):
        """What a stat panel's instant query reads at when, as (host, value) pairs."""
        result = self.get("/api/v1/query", query=expr, time=when)
        return [(series["metric"].get("host"), float(series["value"][1])) for series in result]


class NVMeReportAge(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store = Store(cls.addClassCleanup)

    def test_each_node_shows_its_own_age_and_a_monitored_one_stays_until_taken_off(self):
        """Every push history of three nodes, each monitored or not: a node that pushed in the
        last 7 days shows the seconds since its own last push, a monitored node that has not
        pushed for 7 days or never pushed shows that it has no recent push, and any other node
        shows nothing, whatever the others do."""
        cases = list(itertools.product(STATES, repeat=len(NODES)))
        lines, readings = [], []
        for number, states in enumerate(cases):
            reading = FIRST_READING + number * CASE_EVERY
            expected = {}
            for node, (history, membership) in zip(NODES, states):
                age = HISTORIES[history]
                if membership == "monitored":
                    for recorded in range(reading - 900, reading, RECORDED_EVERY):
                        lines.append(f'{MEMBERSHIP}{{host="{node}"}} 1 {recorded * 1000}')
                if age is not None:
                    # The hour of pushes before the timer stopped, as it pushes them.
                    last = reading - age
                    for pushed in range(last - 3600, last + 1, EVERY):
                        lines.append(f'{HEARTBEAT}{{host="{node}"}} {pushed} {pushed * 1000}')
                if age is not None and age <= KEPT_FOR:
                    expected[node] = float(age)
                elif membership == "monitored":
                    expected[node] = NO_RECENT_PUSH
            readings.append((dict(zip(NODES, states)), reading, expected))
        self.store.push(lines)

        reports = panel("pve NVMe reports")
        targets = {target["refId"]: target["expr"] for target in reports["targets"]}

        def shown(reading):
            tiles = [(host, mapped_text(reports, ref_id, value))
                     for ref_id, expr in sorted(targets.items())
                     for host, value in self.store.instant(expr, reading)]
            # A host named twice would be two tiles for one node.
            return dict(tiles) if len({host for host, _ in tiles}) == len(tiles) else tiles

        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(shown, [reading for _, reading, _ in readings]))
        wrong = [f"{states}: expected {expected}, got {got}"
                 for (states, _, expected), got in zip(readings, results) if got != expected]
        if wrong:
            self.fail(f"{len(wrong)} of {len(readings)} cases differ:\n" + "\n".join(wrong[:10]))


if __name__ == "__main__":
    unittest.main()
