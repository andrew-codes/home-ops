"""Runs the queries of the Proxmox VE host dashboard's Node list and of its per-node tables in
VictoriaMetrics. Needs docker."""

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
# The dashboard's default range.
RANGE = DAY
# Seconds from a node's last host reading to the reading, negative for a node whose
# readings all come after it. The stream sends every 10 seconds.
HOST_READINGS = {
    "reporting": 10,
    "silent 2 hours": 2 * 3600,
    "silent 3 days": 3 * DAY,
}
# The two directed edge-day cases beside that matrix. The Node picker lists a node by its
# readings over the dashboard's range, and VictoriaMetrics finds them by UTC day. Every
# reading falls on an odd whole hour past midnight UTC, from 01:00 to 23:00. So it also
# lists a node whose last reading came 24 hours and 30 minutes before the reading, which is
# before the range on the day the range starts, and a node whose readings run from 15 to
# 30 minutes after the reading, which is after the range on the day it ends.
BEFORE_RANGE = "silent since before the range, on its first day"
AFTER_RANGE = "first reading after the range, on its last day"
EDGE_DAYS = {BEFORE_RANGE: RANGE + 30 * 60, AFTER_RANGE: -30 * 60}
NODES = ("pve-next", "second-node", "third-node")
# A host that still has host readings but is not in the Node picker, and never pushed, so a
# query that skips the picker shows it. Its last reading is 47.5 hours old: before the first
# day of the range at every reading time, and inside what the queries look back over.
UNPICKED = "unpicked-node"
UNPICKED_AGE = 47 * 3600 + 1800
# What a picked node shows, and its color, with nothing to take its age from: no heartbeat in the last 7 days on
# NVMe timer age, no reading in the range or the day before it on Host metrics age.
NONE = ("none", "red")
# The pushes of a case start an hour before its oldest last push, so each case is read
# 7 days and 2 hours after the one before: no reading sees the pushes of another case,
# and the Node picker's days hold no host reading of another case. VictoriaMetrics takes
# an imported timestamp below 2^31 for seconds, not milliseconds, so the first pushes
# come after that many milliseconds. The readings fall on odd hours past midnight UTC.
# A store holds as many cases as fit before today.
CASE_EVERY = KEPT_FOR + 2 * 3600
FIRST_READING = 40 * DAY + 3600
CASES_PER_STORE = 2500
# The dashboard ranges Host metrics age is read at, with the nodes each has: the dashboard's default,
# one shorter than a day and one longer. A store keeps an index for every month its readings span,
# and three nodes at every range spanned 47 years and took 5 GiB.
HOST_AGE_RANGES = {RANGE: NODES, 3600: NODES[:2], 7 * DAY: NODES[:2]}
# The tiles that show one current value for each node, with the seconds each keeps a node after its last reading.
CURRENT_VALUE_TILES = {"CPU usage": 300, "Memory used": 300, "Guest disk": 300, "local-lvm used": 300, "Trim age": 30 * DAY}
# Eight nodes for those tiles, two in each state: when the node last sent a reading, beside the seconds a tile keeps
# it, and the CPU, memory and local-lvm use it sent, in percent. The first two are what production's two nodes sent.
CURRENT_VALUES = {
    "pve-next": ("reporting", 50.0, 80.0, 51.2),
    "second-node": ("reporting", 1.8, 14.7, 1.0),
    "third-node": ("silent, still kept", 72.5, 91.3, 81.6),
    "fourth-node": ("silent, still kept", 0.0, 9.1, 0.0),
    "fifth-node": ("silent, dropped", 95.2, 44.0, 92.4),
    "sixth-node": ("silent, dropped", 21.4, 62.7, 37.9),
    "seventh-node": ("never sent one", 0.0, 0.0, 0.0),
    "eighth-node": ("never sent one", 0.0, 0.0, 0.0),
}


def dashboard():
    return json.loads(DASHBOARD.read_text())


def panel(title):
    (found,) = [p for p in dashboard()["panels"] if p["title"] == title]
    return found


def mapped(panel, matcher, value):
    """What a value shows: the text and color it has in the value mappings of the override with this
    matcher, otherwise the value."""
    for override in panel["fieldConfig"]["overrides"]:
        if override["matcher"] == matcher:
            for prop in override["properties"]:
                if prop["id"] == "mappings":
                    for mapping in prop["value"]:
                        if mapping["type"] == "value" and format(value, "g") in mapping["options"]:
                            shown = mapping["options"][format(value, "g")]
                            return shown["text"], shown.get("color")
    return value


def expected_rows(case, reading):
    """What the panel must show at reading for each node's (heartbeat, host readings), by
    the rule: every node in the Node picker shows its own age while it pushed in the last
    7 days, otherwise none, and no other node shows."""
    first_day = (reading - RANGE) // DAY * DAY
    picked = [node for node, (_, host) in case.items() if reading - EDGE_READINGS[host] >= first_day]
    ages = {node: HEARTBEATS[heartbeat] for node, (heartbeat, _) in case.items()}
    return {node: float(ages[node]) if ages[node] is not None and ages[node] <= KEPT_FOR else NONE
            for node in picked}


EDGE_READINGS = {**HOST_READINGS, **EDGE_DAYS}


class Store(VictoriaMetrics):
    stopped = False

    def stop(self):
        """Stops it once, so the cleanup the helper registered finds it already stopped."""
        if not self.stopped:
            super().stop()
            self.stopped = True

    def push(self, lines):
        """Writes through the endpoint the nvme-health timer posts to, with each push's own time."""
        urllib.request.urlopen(f"{self.url}/api/v1/import/prometheus", "\n".join(lines).encode(), timeout=120)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)


class Grafana:
    """What Grafana sends for the dashboard with All picked, at its default range or one of
    seconds: the Node picker's values from its label_values query over the range, kept by its
    regex and joined as a regex, and $__range in seconds."""

    def __init__(self, store, board, seconds=None):
        (self.node,) = [v for v in board["templating"]["list"] if v["name"] == "node"]
        self.match, self.label = re.fullmatch(r"label_values\((.+), (\w+)\)", self.node["query"]["query"]).groups()
        # Grafana filters nothing when a variable has no regex.
        self.keep = re.compile(self.node["regex"].strip("/") or ".*")
        self.range = seconds or int(re.fullmatch(r"now-(\d+)h", board["time"]["from"])[1]) * 3600
        assert board["time"]["to"] == "now"
        self.store = store

    def picked(self, reading):
        # Grafana's Prometheus plugin asks for whole minutes: the start rounded down, the end up.
        values = self.store.get(f"/api/v1/label/{self.label}/values", **{
            "match[]": self.match, "start": (reading - self.range) // 60 * 60, "end": -(-reading // 60) * 60})
        return [v for v in values if self.keep.fullmatch(v)]

    def instant(self, expr, reading, picked):
        expr = expr.replace("$node", "(" + "|".join(picked) + ")")
        expr = expr.replace("$__range", f"{self.range}s")
        result = self.store.get("/api/v1/query", query=expr, time=reading)
        return [(series["metric"], float(series["value"][1])) for series in result]


def shown_rows(panel, grafana, reading):
    """The rows of a table panel at reading: each node's age or what shows in its place."""
    # One query, because the table shows the values of a second one in a column beside Age.
    (target,) = panel["targets"]
    rows = [(labels.get("host"), mapped(panel, {"id": "byName", "options": "Age"}, value))
            for labels, value in grafana.instant(target["expr"], reading, grafana.picked(reading))]
    # A dict would hide a node that has two rows.
    return dict(rows) if len({name for name, _ in rows}) == len(rows) else rows


class NodeList(unittest.TestCase):
    def test_the_node_list_offers_every_host_that_reports(self):
        """The ask: the Node list does not filter hosts by name."""
        store = Store(self.addCleanup)
        reading = FIRST_READING
        store.push([HOST_SERIES % (node, (reading - 10) * 1000) for node in ("pve-next", "pve")])
        self.assertEqual(sorted(Grafana(store, dashboard()).picked(reading)), ["pve", "pve-next"])


def picker_days(reading, seconds):
    """The first moment the Node picker looks at, and the first after it, for a dashboard range of
    seconds that ends at reading. Only for a range on whole minutes, as in the matrix below, where every
    reading is on a whole hour: Grafana rounds any other range out to whole minutes first, and that
    can move its end into the next UTC day."""
    return (reading - seconds) // DAY * DAY, (reading // DAY + 1) * DAY


def host_histories(reading, seconds):
    """The last reading of each minute of host readings a node sent, by what the node did, for a
    dashboard range of seconds that ends at reading, a whole hour. For such a range the Node picker
    lists a node with a reading from the first moment of the UTC day the range starts to the last of
    the day it ends."""
    first_day, day_after = picker_days(reading, seconds)
    after = reading + 30 * 60
    return {
        "reporting": [reading - 10],
        "silent 61 minutes": [reading - 3660],
        "silent since the middle of the range": [reading - seconds // 2],
        "silent since the range starts": [reading - seconds],
        "silent since the first minute the Node picker looks at": [first_day + 60],
        "silent since just before the Node picker looks": [first_day - 10],
        "silent since just before the Node picker looks, back after the range": [first_day - 10, after],
        "silent since two days before the range, back after it": [reading - seconds - 2 * DAY, after],
        "first reading after the range": [after],
        "first reading on the day after the Node picker looks": [day_after + 600],
    }


class HostMetricsAge(unittest.TestCase):
    def test_each_picked_node_shows_its_own_silence_whatever_the_others_do(self):
        """A node whose host metrics stopped more than an hour ago dropped off this panel while
        another node kept reporting. Every combination of the histories above for the nodes of
        each range, with at least one node picked: each node in the Node picker shows exactly one
        row, the seconds since its own last reading, or none when it sent none in the range or
        the 24 hours before it, and no other node shows."""
        host_age = panel("Host metrics age")
        store = Store(self.addCleanup)
        lines, cases, reading = [], [], FIRST_READING
        for seconds, nodes in HOST_AGE_RANGES.items():
            # The query looks from a day before the range to a day and a minute after it, and a case's
            # own readings start two days before its range. Three days and two hours between the ranges
            # of two cases keep each out of the other's reach, and the hours move the time of day.
            apart = seconds + 3 * DAY + 2 * 3600
            for names in itertools.product(host_histories(reading, seconds), repeat=len(nodes)):
                reading += apart
                histories = host_histories(reading, seconds)
                case = {node: histories[name] for node, name in zip(nodes, names)}
                for node, runs in case.items():
                    lines += [HOST_SERIES % (node, sent * 1000) for last in runs for sent in range(last - 60, last + 1, 10)]
                first_day, day_after = picker_days(reading, seconds)
                expected = {}
                for node, runs in case.items():
                    if any(first_day <= last < day_after for last in runs):
                        ages = [reading - last for last in runs if 0 <= reading - last < seconds + DAY]
                        expected[node] = float(min(ages)) if ages else NONE
                if expected:
                    cases.append((seconds, reading, dict(zip(nodes, names)), expected))
        store.push(lines)
        board = dashboard()
        grafanas = {seconds: Grafana(store, board, seconds) for seconds in HOST_AGE_RANGES}
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(lambda case: shown_rows(host_age, grafanas[case[0]], case[1]), cases))
        wrong = [f"range {seconds} s, {names}: expected {expected}, got {got}"
                 for (seconds, _, names, expected), got in zip(cases, results) if got != expected]
        if wrong:
            self.fail(f"{len(wrong)} of {len(cases)} cases differ:\n" + "\n".join(wrong[:10]))

    def test_a_node_picked_only_by_the_rounded_end_of_the_range_shows_none(self):
        """A range that ends 30 seconds before midnight UTC, which the whole hours of the matrix never
        reach: Grafana rounds that end up to midnight, so the Node picker also looks at the whole day
        after it and lists a node whose one reading comes 10 seconds before that day ends. By the rule
        above, each picked node has a row, it shows none."""
        store = Store(self.addCleanup)
        midnight = FIRST_READING // DAY * DAY
        reading, (reporting, later, *_) = midnight - 30, NODES
        store.push([HOST_SERIES % (reporting, (reading - 10) * 1000), HOST_SERIES % (later, (midnight + DAY - 10) * 1000)])
        grafana = Grafana(store, dashboard())
        self.assertEqual(sorted(grafana.picked(reading)), [reporting, later])
        self.assertEqual(shown_rows(panel("Host metrics age"), grafana, reading), {reporting: 10.0, later: NONE})


def silence(state, tile):
    """Seconds from the last reading of a node in this state to the reading of the tile, or None."""
    kept = CURRENT_VALUE_TILES[tile]
    return {"reporting": 10, "silent, still kept": kept - 10, "silent, dropped": kept + 10, "never sent one": None}[state]


def current_values(node, reading):
    """What the tiles that keep this node at reading must show for it, and the lines it sent before reading: the last
    minute of the metric stream, every 10 seconds, and the pushes of its last two clean trims, a week apart.
    Only the last reading and the last trim carry the values above. The earlier ones are lower for some nodes and
    higher for others, so that the average, the highest or the lowest of a tile's window is not its value."""
    state, *percents = CURRENT_VALUES[node]
    if state == "never sent one":
        return {}, []
    cpu, memory, lvm = percents
    last, trimmed = reading - silence(state, "CPU usage"), reading - silence(state, "Trim age")
    lines = [f"{series} {value} {last * 1000}" for series, value in host_stream(node, *percents).items()]
    for series, value in host_stream(node, *((100 - percent) / 2 for percent in percents)).items():
        lines += [f"{series} {value} {sent * 1000}" for sent in range(last - 60, last, 10)]
    lines += [f'pve_trim_last_success_timestamp_seconds{{host="{node}"}} {trim} {trim * 1000}' for trim in (trimmed - 7 * DAY, trimmed)]
    if state == "silent, dropped":
        return {}, lines
    return {"CPU usage": cpu, "Memory used": memory, "Guest disk": lvm, "local-lvm used": lvm, "Trim age": round((reading - trimmed) / DAY, 6)}, lines


def host_stream(node, cpu, memory, lvm):
    """The series of one reading of the metric stream, for these percents of CPU, memory and local-lvm use."""
    host, storage = f'object="nodes",host="{node}"', f'object="storages",nodename="{node}"'
    total, pool = 132607143936, 1836111101952
    return {
        f"cpustat_cpu{{{host}}}": cpu / 100,
        f"memory_memtotal{{{host}}}": total,
        f"memory_memavailable{{{host}}}": total * (1 - memory / 100),
        f'system_used{{{storage},host="local-lvm",type="lvmthin"}}': pool * lvm / 100,
        f'system_total{{{storage},host="local-lvm",type="lvmthin"}}': pool,
        # Another storage of the node, which none of these tiles is about.
        f'system_used{{{storage},host="local",type="dir"}}': 23198197145,
        f'system_total{{{storage},host="local",type="dir"}}': 100861726720,
    }


def table_rows(panel, grafana, reading, picked):
    """The rows of a table panel, sorted: each row's columns by the names the table gives them, and its value."""
    (target,) = panel["targets"]
    (columns,) = [t["options"] for t in panel["transformations"] if t["id"] == "organize"]
    return sorted((sorted((columns["renameByName"].get(label, label), text) for label, text in labels.items()
                          if not columns["excludeByName"].get(label)), round(value, 6))
                  for labels, value in grafana.instant(target["expr"], reading, picked))


class CurrentValueTiles(unittest.TestCase):
    def test_each_picked_node_with_a_value_has_one_row_of_its_name_and_value(self):
        """The ask: these tiles name every node beside its value with four or more nodes picked. For every choice
        of one to eight of the nodes above, each tile has exactly one row for each picked node with a reading in
        the tile's window, with that node's own last value, and no other row. A row has no column beside Node and the
        value, because a table shows every label of its query as a column, which takes the room the name needs."""
        store = Store(self.addCleanup)
        # Later than FIRST_READING: a trim more than 15 days before that falls below 2^31 milliseconds.
        reading = FIRST_READING + CURRENT_VALUE_TILES["Trim age"]
        sent = {node: current_values(node, reading) for node in CURRENT_VALUES}
        store.push([line for _, lines in sent.values() for line in lines])
        grafana = Grafana(store, dashboard())
        tiles = {title: panel(title) for title in CURRENT_VALUE_TILES}
        cases = [(title, picked) for title in tiles for count in range(1, len(sent) + 1)
                 for picked in itertools.combinations(sent, count)]
        with concurrent.futures.ThreadPoolExecutor(8) as threads:
            results = list(threads.map(lambda case: table_rows(tiles[case[0]], grafana, reading, case[1]), cases))
        wrong = []
        for (title, picked), got in zip(cases, results):
            expected = sorted(([("Node", node)], sent[node][0][title]) for node in picked if title in sent[node][0])
            if got != expected:
                wrong.append(f"{title} with {', '.join(picked)}: expected {expected}, got {got}")
        if wrong:
            self.fail(f"{len(wrong)} of {len(cases)} cases differ:\n" + "\n".join(wrong[:10]))


class NVMeTimerAge(unittest.TestCase):
    def test_each_picked_node_shows_its_own_heartbeat_age_whatever_the_others_do(self):
        """A node whose NVMe health timer stopped more than an hour ago dropped off this
        panel while another node kept pushing. Every combination of the heartbeat and host
        reading states above for three nodes beside the unpicked host, with at least one
        node picked: each node in the Node picker shows exactly one row, the seconds since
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

    def test_directed_edge_day_nodes_with_no_heartbeat_show_none(self):
        """A node with no heartbeat that the Node picker lists only for host readings on the
        day the range starts, or only for those on the day it ends, shows none, as the
        rule says of every picked node. Each case is one such node beside two that push."""
        timer_age = panel("NVMe timer age")
        others = {node: ("pushing", "reporting") for node in NODES[1:]}
        cases = [{NODES[0]: ("never pushed", host), **others} for host in EDGE_DAYS]
        self.assertEqual(self.wrong_cases(timer_age, cases), (len(cases), []))

    def test_a_node_first_reporting_the_day_after_a_rounded_up_end_shows_none(self):
        """A range that ends 30 seconds before midnight UTC: the Node picker's end rounds up to
        midnight, so it lists every host with a reading on the day that starts then, also one
        whose only reading comes 10 seconds before that day ends. That node has no heartbeat,
        so by the rule it shows none, beside one that pushes."""
        store = Store(self.addCleanup)
        midnight = FIRST_READING // DAY * DAY + DAY
        reading = midnight - 30
        late, pushing = NODES[:2]
        store.push([HOST_SERIES % (late, (midnight + DAY - 10) * 1000),
                    HOST_SERIES % (pushing, (reading - 10) * 1000),
                    f'{HEARTBEAT}{{host="{pushing}"}} {reading - 120} {(reading - 120) * 1000}'])
        self.assertEqual(shown_rows(panel("NVMe timer age"), Grafana(store, dashboard()), reading),
                         {late: NONE, pushing: 120.0})

    def test_a_pushing_node_whose_clock_runs_ahead_shows_its_age(self):
        """A push VictoriaMetrics takes 5 seconds before a read, from a node whose clock runs 6
        seconds ahead, carries a time 1 second after the read. The node pushed in the last
        7 days, so by the rule it shows an age, 0, and not none."""
        store = Store(self.addCleanup)
        reading, node = FIRST_READING, NODES[0]
        store.push([HOST_SERIES % (node, (reading - 10) * 1000),
                    f'{HEARTBEAT}{{host="{node}"}} {reading + 1} {(reading - 5) * 1000}'])
        self.assertEqual(shown_rows(panel("NVMe timer age"), Grafana(store, dashboard()), reading), {node: 0.0})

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
        cases = [(case, reading) for case, reading in zip(chunk, readings) if expected_rows(case, reading)]
        lines = []
        for case, reading in cases:
            host_ages = {node: EDGE_READINGS[host] for node, (_, host) in case.items()} | {UNPICKED: UNPICKED_AGE}
            for node, host_age in host_ages.items():
                last_host = reading - host_age
                for sent in range(last_host - 900, last_host + 1, 60):
                    lines.append(HOST_SERIES % (node, sent * 1000))
                age = HEARTBEATS[case[node][0]] if node in case else None
                if age is not None:
                    # The hour of pushes before the timer stopped, as it pushes them.
                    last = reading - age
                    for pushed in range(last - 3600, last + 1, EVERY):
                        lines.append(f'{HEARTBEAT}{{host="{node}"}} {pushed} {pushed * 1000}')
        store.push(lines)

        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            results = list(pool.map(lambda case: shown_rows(timer_age, grafana, case[1]), cases))
        return len(cases), [f"{case}: expected {expected_rows(case, reading)}, got {got}"
                            for (case, reading), got in zip(cases, results) if got != expected_rows(case, reading)]


if __name__ == "__main__":
    unittest.main()
