"""Runs the Hardware health dashboard's pve NVMe reports query in VictoriaMetrics. Needs docker."""

import concurrent.futures
import itertools
import json
import re
import time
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
# The cluster's VictoriaMetrics evaluates a read stamped near now this many seconds earlier
# (-search.latencyOffset at its default; vmsingle.yaml does not set it). The panel reads the last
# 2 minutes of the record before that, so a node leaves 150 seconds after its newest record sample.
READ_LAG = 30
RECORD_WINDOW = 120
EDGE = RECORD_WINDOW + READ_LAG
# Seconds from a node's newest record sample to a reading near now, 20 either side of that edge:
# a reading that takes up to MAY_TAKE seconds still lands inside for the first.
INSIDE_EDGE, OUTSIDE_EDGE = EDGE - 20, EDGE + 20
MAY_TAKE = 15
# Grafana sends each query of a panel as its own request, and VictoriaMetrics evaluates a read
# stamped near now at that request's own arrival less READ_LAG, so one refresh can read at several
# times. Here they are a second apart, which puts a cutoff half a second past the first between them.
REQUESTS_APART = 1


def panel(title):
    (found,) = [p for p in json.loads(DASHBOARD.read_text())["panels"] if p["title"] == title]
    return found


def mapped_text(panel, ref_id, value):
    """The text a value of the query ref_id shows: by the value mappings of an override for that
    query if it has one, as Grafana applies them in place of the panel's own, otherwise by the panel's."""
    mappings = panel["fieldConfig"]["defaults"].get("mappings", [])
    for override in panel["fieldConfig"]["overrides"]:
        if override["matcher"] == {"id": "byFrameRefID", "options": ref_id}:
            mappings = next((prop["value"] for prop in override["properties"] if prop["id"] == "mappings"), mappings)
    for mapping in mappings:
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


def shown(reports, store, reading, apart=0):
    """The panel's tiles at reading as {name: value or mapped text}, or a list if a name shows twice.
    Each query after the first is read apart seconds after the one before it."""
    tiles = [(re.sub(r"\{\{(\w+)\}\}", lambda name: labels.get(name[1], ""), target["legendFormat"]),
              mapped_text(reports, target["refId"], value))
             for number, target in enumerate(reports["targets"])
             for labels, value in store.instant(target["expr"], reading + number * apart)]
    # A name shown twice would be two tiles for one node.
    return dict(tiles) if len({name for name, _ in tiles}) == len(tiles) else tiles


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
        readings = [FIRST_READING + number * CASE_EVERY for number in range(len(cases))]
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(lambda reading: shown(reports, store, reading), readings))
        wrong = [f"{case}: expected {expected_tiles(case)}, got {got}"
                 for case, got in zip(cases, results) if got != expected_tiles(case)]
        if wrong:
            self.fail(f"{len(wrong)} of {len(cases)} cases differ:\n" + "\n".join(wrong[:10]))


class NVMeReportAgeNearNow(unittest.TestCase):
    """Intent, from the panel's review: the record's 2 minute lookback runs from the cluster's
    lagged evaluation time, not from the clock. Read here as Grafana reads the panel, at now."""

    def test_the_record_names_a_node_until_its_newest_sample_is_two_and_a_half_minutes_old(self):
        """A node whose newest record sample is 130 seconds old still shows, by its age or as
        none in 7 days, and one whose newest is 170 seconds old has left; when every sample is
        that old, the list counts as missing."""
        reports = panel("pve NVMe reports")
        recent, silent = 120, KEPT_FOR + DAY
        cases = {
            "nodes taken off while pve-next stays listed": (
                {"pve-next": (recent, 0), "second-node": (recent, INSIDE_EDGE), "third-node": (recent, OUTSIDE_EDGE),
                 "fourth-node": (silent, INSIDE_EDGE), "fifth-node": (silent, OUTSIDE_EDGE)},
                {"pve-next": "age", "second-node": "age", "fourth-node": NO_RECENT_PUSH}),
            "the whole record stopped inside the edge": (
                {"pve-next": (recent, INSIDE_EDGE), "second-node": (silent, INSIDE_EDGE)},
                {"pve-next": "age", "second-node": NO_RECENT_PUSH}),
            "the whole record stopped outside the edge": (
                {"pve-next": (recent, OUTSIDE_EDGE), "second-node": (silent, OUTSIDE_EDGE)},
                {"pve-next": "age", NODE_LIST: LIST_MISSING}),
        }
        for name, (nodes, expected) in cases.items():
            with self.subTest(name):
                store = Store(self.addCleanup, cluster_read_lag=True)
                began = time.time()
                lines = []
                for node, (pushed_ago, recorded_ago) in nodes.items():
                    newest = int(began) - recorded_ago
                    lines += [f'{MEMBERSHIP}{{host="{node}"}} 1 {at * 1000}'
                              for at in range(newest - 900, newest + 1, RECORDED_EVERY)]
                    last = int(began) - pushed_ago
                    lines += [f'{HEARTBEAT}{{host="{node}"}} {at} {at * 1000}' for at in range(last - 3600, last + 1, EVERY)]
                store.push(lines)
                got = shown(reports, store, time.time())
                took = time.time() - began
                self.assertLess(took, MAY_TAKE, "the reading came too late for the cases either side of the edge")
                kinds = ({tile: "age" if isinstance(value, float) else value for tile, value in got.items()}
                         if isinstance(got, dict) else got)
                self.assertEqual(kinds, expected)


class NVMeReportOneRefresh(unittest.TestCase):
    """Intent, from the captain's choice on the panel's review: one refresh shows each node once,
    with one state, even when its reads land on both sides of a cutoff."""

    def test_a_refresh_read_across_a_cutoff_shows_each_node_once(self):
        """The refresh's reads are REQUESTS_APART seconds apart and a cutoff falls half a second
        after the first: a listed node's last push leaving the 7 days, or the record's newest
        sample leaving its 2 minutes. Each node shows once, as it stood at the first read."""
        reports = panel("pve NVMe reports")
        cases = {
            "a listed node's last push leaves the 7 days": (
                {"pve-next": (120, 30), "second-node": (KEPT_FOR - 0.5, 30)},
                {"pve-next": "age", "second-node": "age"}),
            "the record's newest sample leaves its 2 minutes": (
                {"pve-next": (120, RECORD_WINDOW - 0.5), "second-node": (KEPT_FOR + DAY, RECORD_WINDOW - 0.5)},
                {"pve-next": "age", "second-node": NO_RECENT_PUSH}),
        }
        self.check(reports, cases, REQUESTS_APART)

    def test_a_pushing_node_whose_clock_runs_ahead_shows_its_age(self):
        """A push VictoriaMetrics takes 5 seconds before a read, from a node whose clock runs 6
        seconds ahead, carries a time 1 second after the read: the node still shows an age, 0, not a state."""
        reports = panel("pve NVMe reports")
        cases = {"pve-next's clock runs ahead": ({"pve-next": (5, 30, 6)}, {"pve-next": "age"})}
        self.check(reports, cases, 0)

    def check(self, reports, cases, apart):
        reading = FIRST_READING
        for name, (nodes, expected) in cases.items():
            with self.subTest(name):
                # A store per case: a silent node's pushes, 8 days old, would land in another case's 7 days.
                store = Store(self.addCleanup)
                lines = []
                for node, (pushed_ago, recorded_ago, *ahead) in nodes.items():
                    newest = reading - recorded_ago
                    lines += [f'{MEMBERSHIP}{{host="{node}"}} 1 {round((newest - back) * 1000)}'
                              for back in range(0, 901, RECORDED_EVERY)]
                    last = reading - pushed_ago
                    # The value is the node's own clock; the timestamp is when VictoriaMetrics took it.
                    lines += [f'{HEARTBEAT}{{host="{node}"}} {last - back + sum(ahead)} {round((last - back) * 1000)}'
                              for back in range(0, 3601, EVERY)]
                store.push(lines)
                # An age is the seconds from the node's push time, by its own clock, to the read, and never below 0.
                ages = {node: float(max(pushed_ago - sum(ahead), 0)) for node, (pushed_ago, _, *ahead) in nodes.items()}
                self.assertEqual(shown(reports, store, reading, apart),
                                 {tile: ages[tile] if kind == "age" else kind for tile, kind in expected.items()})


if __name__ == "__main__":
    unittest.main()
