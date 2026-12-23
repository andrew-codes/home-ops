"""Runs the Proxmox VE host dashboard's NVMe timer age queries in VictoriaMetrics. Needs docker."""

import concurrent.futures
import itertools
import json
import re
import unittest
import urllib.request
from pathlib import Path

from victoria_metrics import VictoriaMetrics

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/pve.json"

HEARTBEAT = "nvme_health_push_timestamp_seconds"
HOST_QUERY = 'memory_memtotal{object="nodes",host=~"$node"}'
# The host series of the Proxmox metric stream, as pve-next reports it (apps/pve/tests).
HOST_SERIES = 'memory_memtotal{object="nodes",host="%s"} 132607143936 %d'
# The nvme-health timer of each Proxmox VE node pushes every 5 minutes.
EVERY = 300
DAY = 86400
# The panel shows a node's age for 7 days after its last heartbeat.
KEPT_FOR = 7 * DAY
# Seconds from a node's last heartbeat to the reading, or None for a node that never
# pushed. A node's age leaves the panel at the 7 day edge, so two cases sit a minute
# either side of it: a push exactly on the edge would test which end of its window
# VictoriaMetrics includes, not the panel.
HEARTBEATS = {
    "pushing": 120,
    "stopped 10 minutes ago": 600,
    "stopped 61 minutes ago": 3660,
    "stopped 3 days ago": 3 * DAY,
    "stopped just inside 7 days ago": KEPT_FOR - 60,
    "stopped just outside 7 days ago": KEPT_FOR + 60,
    "never pushed": None,
}
# The dashboard's default range.
RANGE = DAY
# Seconds from a node's last host reading to the reading, negative for a node whose
# readings all come after it. The stream sends every 10 seconds. The Node picker lists a
# node by these readings over the dashboard's range, and VictoriaMetrics finds them by UTC
# day, so it also lists a node whose last reading came before the range on the day the
# range starts, and one whose first reading comes after the range ends on the day it ends.
# Every reading falls on an odd whole hour past midnight UTC, from 01:00 to 23:00: 24 hours
# and 30 minutes before it is on the day the range starts, and 30 minutes after it is on
# the day the range ends.
BEFORE_RANGE = "silent since before the range, on its first day"
AFTER_RANGE = "first reading after the range, on its last day"
HOST_READINGS = {
    "reporting": 10,
    "silent 2 hours": 2 * 3600,
    BEFORE_RANGE: RANGE + 30 * 60,
    AFTER_RANGE: -30 * 60,
    "silent 3 days": 3 * DAY,
}
NODES = ("pve-next", "second-node", "third-node")
# The retired host the Node picker leaves out by its regex. It still reports host readings
# and never pushed, so a query that skips the picker shows it.
RETIRED = "pve"
# What a picked node with no heartbeat in the last 7 days shows.
NONE = "none"
# The pushes of a case start an hour before its oldest last push, so each case is read
# 7 days and 2 hours after the one before: no reading sees the pushes of another case,
# and the Node picker's days hold no host reading of another case. VictoriaMetrics takes
# an imported timestamp below 2^31 for seconds, not milliseconds, so the first pushes
# come after that many milliseconds. The readings fall on odd hours past midnight UTC.
# A store holds as many cases as fit before today.
CASE_EVERY = KEPT_FOR + 2 * 3600
FIRST_READING = 40 * DAY + 3600
CASES_PER_STORE = 2500


def dashboard():
    return json.loads(DASHBOARD.read_text())


def panel(title):
    (found,) = [p for p in dashboard()["panels"] if p["title"] == title]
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


def expected_tiles(case, reading):
    """What the panel must show at reading for each node's (heartbeat, host readings), by
    the rule: every node in the Node picker shows its own age while it pushed in the last
    7 days, otherwise none, and no other node shows."""
    first_day = (reading - RANGE) // DAY * DAY
    picked = [node for node, (_, host) in case.items() if reading - HOST_READINGS[host] >= first_day]
    ages = {node: HEARTBEATS[heartbeat] for node, (heartbeat, _) in case.items()}
    return {node: float(ages[node]) if ages[node] is not None and ages[node] <= KEPT_FOR else NONE
            for node in picked}


class Store(VictoriaMetrics):
    stopped = False

    def stop(self):
        """Stops it once, so the cleanup the helper registered finds it already stopped."""
        if not self.stopped:
            self.stopped = True
            super().stop()

    def push(self, lines):
        """Writes through the endpoint the nvme-health timer posts to, with each push's own time."""
        urllib.request.urlopen(f"{self.url}/api/v1/import/prometheus", "\n".join(lines).encode(), timeout=120)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)


class Grafana:
    """What Grafana sends for the dashboard at its default range with All picked: the Node
    picker's values from its label_values query over the range, kept by its regex and
    joined as a regex, and $__range in seconds."""

    def __init__(self, store, board):
        (self.node,) = [v for v in board["templating"]["list"] if v["name"] == "node"]
        self.match, self.label = re.fullmatch(r"label_values\((.+), (\w+)\)", self.node["query"]["query"]).groups()
        self.keep = re.compile(self.node["regex"].strip("/"))
        self.range = int(re.fullmatch(r"now-(\d+)h", board["time"]["from"])[1]) * 3600
        assert board["time"]["to"] == "now"
        self.store = store

    def picked(self, reading):
        values = self.store.get(f"/api/v1/label/{self.label}/values", **{
            "match[]": self.match, "start": reading - self.range, "end": reading})
        return [v for v in values if self.keep.fullmatch(v)]

    def instant(self, expr, reading, picked):
        expr = expr.replace("$node", "(" + "|".join(picked) + ")")
        expr = expr.replace("$__range", f"{self.range}s")
        result = self.store.get("/api/v1/query", query=expr, time=reading)
        return [(series["metric"], float(series["value"][1])) for series in result]


class NVMeTimerAge(unittest.TestCase):
    def test_each_picked_node_shows_its_own_heartbeat_age_whatever_the_others_do(self):
        """A node whose NVMe health timer stopped more than an hour ago dropped off this
        panel while another node kept pushing. Every combination of the heartbeat and host
        reading states above for three nodes beside the retired host, with at least one
        node picked: each node in the Node picker shows exactly one tile, the seconds since
        its own last heartbeat while it pushed in the last 7 days, otherwise none, and no
        other node shows."""
        timer_age = panel("NVMe timer age")
        states = list(itertools.product(HEARTBEATS, HOST_READINGS))
        cases = [dict(zip(NODES, case)) for case in itertools.product(states, repeat=len(NODES))]
        chunks = [cases[start:start + CASES_PER_STORE] for start in range(0, len(cases), CASES_PER_STORE)]
        # One store at a time, each stopped before the next starts: a store holds about
        # 2 GiB, and a store per chunk side by side ran the shared host out of memory.
        results = [self.wrong_cases(timer_age, chunk) for chunk in chunks]
        checked = sum(count for count, _ in results)
        wrong = [line for _, lines in results for line in lines]
        if wrong:
            self.fail(f"{len(wrong)} of {checked} cases differ:\n" + "\n".join(wrong[:10]))

    def test_the_boundary_fixture_rejects_a_panel_without_the_day_fallback(self):
        """Break check of the picker's two UTC-day boundaries: a node listed only for its
        readings on the day the range starts, or only for those on the day it ends, has no
        tile once the matching fallback is taken out of the second query, while the
        committed panel shows each."""
        timer_age = panel("NVMe timer age")
        others = {node: ("pushing", "reporting") for node in NODES[1:]}
        cases = [{NODES[0]: ("never pushed", host), **others} for host in (BEFORE_RANGE, AFTER_RANGE)]
        fallback = timer_age["targets"][1]["expr"]
        starts = f" or last_over_time({HOST_QUERY}[1d] offset $__range)"
        ends = f" or last_over_time({HOST_QUERY}[1d] offset -1d)"
        self.assertIn(starts, fallback)
        self.assertIn(ends, fallback)
        self.assertEqual(self.wrong_cases(timer_age, cases), (2, []))
        for removed, host in ((starts, BEFORE_RANGE), (ends, AFTER_RANGE)):
            broken = json.loads(json.dumps(timer_age))
            broken["targets"][1]["expr"] = fallback.replace(removed, "")
            checked, wrong = self.wrong_cases(broken, cases)
            self.assertEqual(checked, 2)
            self.assertEqual(len(wrong), 1, wrong)
            self.assertIn(host, wrong[0])

    def wrong_cases(self, timer_age, chunk):
        """How many cases of chunk it checked, and a line for each the panel shows wrong."""
        store = Store(self.addCleanup)
        try:
            return self.read_cases(store, timer_age, chunk)
        finally:
            store.stop()

    def read_cases(self, store, timer_age, chunk):
        grafana = Grafana(store, dashboard())
        readings = [FIRST_READING + number * CASE_EVERY for number in range(len(chunk))]
        # With no node in the picker the panel has no node to show, and what Grafana puts in
        # place of $node then is not what this check is about, so those cases are left out.
        cases = [(case, reading) for case, reading in zip(chunk, readings) if expected_tiles(case, reading)]
        lines = []
        for case, reading in cases:
            for node, (heartbeat, host) in {**case, RETIRED: ("never pushed", "reporting")}.items():
                last_host = reading - HOST_READINGS[host]
                for sent in range(last_host - 900, last_host + 1, 60):
                    lines.append(HOST_SERIES % (node, sent * 1000))
                age = HEARTBEATS[heartbeat]
                if age is not None:
                    # The hour of pushes before the timer stopped, as it pushes them.
                    last = reading - age
                    for pushed in range(last - 3600, last + 1, EVERY):
                        lines.append(f'{HEARTBEAT}{{host="{node}"}} {pushed} {pushed * 1000}')
        store.push(lines)

        def shown(reading):
            picked = grafana.picked(reading)
            tiles = [(re.sub(r"\{\{(\w+)\}\}", lambda name: labels.get(name[1], ""), target["legendFormat"]),
                      mapped_text(timer_age, target["refId"], value))
                     for target in timer_age["targets"]
                     for labels, value in grafana.instant(target["expr"], reading, picked)]
            # A name shown twice would be two tiles for one node.
            return dict(tiles) if len({name for name, _ in tiles}) == len(tiles) else tiles

        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(shown, [reading for _, reading in cases]))
        return len(cases), [f"{case}: expected {expected_tiles(case, reading)}, got {got}"
                            for (case, reading), got in zip(cases, results) if got != expected_tiles(case, reading)]


if __name__ == "__main__":
    unittest.main()
