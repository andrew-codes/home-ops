"""Runs the Hardware health dashboard's pve NVMe reports queries in VictoriaMetrics. Needs docker."""

import concurrent.futures
import itertools
import json
import re
import unittest
import urllib.request
from pathlib import Path

from victoria_metrics import VictoriaMetrics

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/hardware-health.json"

HEARTBEAT = "nvme_health_push_timestamp_seconds"
# One series per listed node, written by vmalert from the pve-expected-nodes rules every 30
# seconds (deployments/production/pve-expected-nodes, deployments/base/alerting/vmalert.yaml).
MEMBERSHIP = "pve:expected_node"
RECORDED_EVERY = 30
# The newest record sample a reading sees is up to a minute old: one evaluation interval,
# plus the 30 seconds VictoriaMetrics keeps the newest samples out of a read by default.
NEWEST_RECORD = 60
# A node taken off the record this long before a reading has left the panel.
TAKEN_OFF = 180
# The nvme-health timer of each Proxmox VE node pushes every 5 minutes.
EVERY = 300
DAY = 86400
# The panel shows a node's age for 7 days after its last push.
KEPT_FOR = 7 * DAY
# What a listed node shows once it has no age to show, and the tile that says the record is not arriving.
NO_RECENT_PUSH = "none in 7 days"
NODE_LIST = "node list"
LIST_MISSING = "missing"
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


def expected_tiles(states):
    """What the panel must show for each node's (history, membership), by the rule."""
    listed = [node for node, (_, membership) in states.items() if membership == "listed"]
    ages = {node: float(HISTORIES[history]) for node, (history, _) in states.items()
            if HISTORIES[history] is not None and HISTORIES[history] <= KEPT_FOR}
    if not listed:
        return {**ages, NODE_LIST: LIST_MISSING}
    return {node: ages.get(node, NO_RECENT_PUSH) for node in listed}


class Store(VictoriaMetrics):
    def push(self, lines):
        """Writes through the endpoint the nvme-health timer posts to, with each push's own time."""
        urllib.request.urlopen(f"{self.url}/api/v1/import/prometheus", "\n".join(lines).encode(), timeout=60)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)

    def instant(self, expr, when):
        """What a stat panel's instant query reads at when, as (labels, value) pairs."""
        result = self.get("/api/v1/query", query=expr, time=when)
        return [(series["metric"], float(series["value"][1])) for series in result]


class NVMeReportAge(unittest.TestCase):
    def test_each_listed_node_shows_its_own_age_until_it_is_taken_off_the_record(self):
        """Every push history of three nodes, each listed in the record or not: while the
        record arrives, each listed node shows the seconds since its own last push, or that it
        has no push in the last 7 days, and no other node shows; while no node is listed, every
        node that pushed in the last 7 days shows its age beside a missing node list. Whatever
        the others do, and with a node that is not listed either never listed or taken off the
        record 3 minutes before the reading."""
        reports = panel("pve NVMe reports")
        for unlisted in ("never listed", f"taken off {TAKEN_OFF // 60} minutes ago"):
            with self.subTest(unlisted=unlisted):
                self.check_every_case(reports, unlisted)

    def check_every_case(self, reports, unlisted):
        # A store of its own, so the cases of each kind of unlisted node fit between 1970 and now.
        store = Store(self.addCleanup)
        states = list(itertools.product(HISTORIES, ("listed", unlisted)))
        cases = [dict(zip(NODES, case)) for case in itertools.product(states, repeat=len(NODES))]
        lines = []
        for number, case in enumerate(cases):
            reading = FIRST_READING + number * CASE_EVERY
            for node, (history, membership) in case.items():
                newest = {"listed": NEWEST_RECORD, "never listed": None}.get(membership, TAKEN_OFF)
                if newest is not None:
                    for recorded in range(reading - 900, reading - newest + 1, RECORDED_EVERY):
                        lines.append(f'{MEMBERSHIP}{{host="{node}"}} 1 {recorded * 1000}')
                age = HISTORIES[history]
                if age is not None:
                    # The hour of pushes before the timer stopped, as it pushes them.
                    last = reading - age
                    for pushed in range(last - 3600, last + 1, EVERY):
                        lines.append(f'{HEARTBEAT}{{host="{node}"}} {pushed} {pushed * 1000}')
        store.push(lines)

        def shown(reading):
            tiles = [(re.sub(r"\{\{(\w+)\}\}", lambda name: labels.get(name[1], ""), target["legendFormat"]),
                      mapped_text(reports, target["refId"], value))
                     for target in reports["targets"]
                     for labels, value in store.instant(target["expr"], reading)]
            # A name shown twice would be two tiles for one node.
            return dict(tiles) if len({name for name, _ in tiles}) == len(tiles) else tiles

        readings = [FIRST_READING + number * CASE_EVERY for number in range(len(cases))]
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(shown, readings))
        wrong = [f"{case}: expected {expected_tiles(case)}, got {got}"
                 for case, got in zip(cases, results) if got != expected_tiles(case)]
        if wrong:
            self.fail(f"{len(wrong)} of {len(cases)} cases differ:\n" + "\n".join(wrong[:10]))


if __name__ == "__main__":
    unittest.main()
