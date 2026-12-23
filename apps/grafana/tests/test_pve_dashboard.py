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
# Seconds from a node's last host reading to the reading. The stream sends every 10
# seconds. The Node picker lists a node by these readings over the dashboard's range, and
# VictoriaMetrics finds them by day, so a node silent for 3 days is out of a 24 hour picker
# and one silent for 2 hours is still in it.
HOST_READINGS = {
    "reporting": 10,
    "silent 2 hours": 2 * 3600,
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
# come after that many milliseconds. A store holds as many cases as fit before today.
CASE_EVERY = KEPT_FOR + 2 * 3600
FIRST_READING = 40 * DAY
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


def expected_tiles(case):
    """What the panel must show for each node's (heartbeat, host readings), by the rule:
    every node in the Node picker shows its own age while it pushed in the last 7 days,
    otherwise none, and no other node shows."""
    picked = [node for node, (_, host) in case.items() if HOST_READINGS[host] < DAY]
    ages = {node: HEARTBEATS[heartbeat] for node, (heartbeat, _) in case.items()}
    return {node: float(ages[node]) if ages[node] is not None and ages[node] <= KEPT_FOR else NONE
            for node in picked}


class Store(VictoriaMetrics):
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
        panel while another node kept pushing. Every heartbeat and host reading history of
        three nodes beside the retired host: each node in the Node picker shows exactly one
        tile, the seconds since its own last heartbeat while it pushed in the last 7 days,
        otherwise none, and no other node shows."""
        timer_age = panel("NVMe timer age")
        states = list(itertools.product(HEARTBEATS, HOST_READINGS))
        cases = [dict(zip(NODES, case)) for case in itertools.product(states, repeat=len(NODES))]
        # With no node in the picker the panel has no node to show, and what Grafana puts in
        # place of $node then is not what this check is about, so those cases are left out.
        cases = [case for case in cases if expected_tiles(case)]
        chunks = [cases[start:start + CASES_PER_STORE] for start in range(0, len(cases), CASES_PER_STORE)]
        with concurrent.futures.ThreadPoolExecutor(len(chunks)) as pool:
            wrong = [line for lines in pool.map(lambda chunk: self.wrong_cases(timer_age, chunk), chunks)
                     for line in lines]
        if wrong:
            self.fail(f"{len(wrong)} of {len(cases)} cases differ:\n" + "\n".join(wrong[:10]))

    def wrong_cases(self, timer_age, cases):
        store = Store(self.addCleanup)
        grafana = Grafana(store, dashboard())
        lines = []
        for number, case in enumerate(cases):
            reading = FIRST_READING + number * CASE_EVERY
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

        readings = [FIRST_READING + number * CASE_EVERY for number in range(len(cases))]
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(shown, readings))
        return [f"{case}: expected {expected_tiles(case)}, got {got}"
                for case, got in zip(cases, results) if got != expected_tiles(case)]


if __name__ == "__main__":
    unittest.main()
