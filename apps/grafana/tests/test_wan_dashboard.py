"""Runs the Internet (WAN) dashboard's own queries in VictoriaMetrics. Needs docker."""

import json
import re
import subprocess
import time
import unittest
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/wan.json"
VMSINGLE = ROOT / "deployments/base/metrics/vmsingle.yaml"

SCRAPE = 60
# The router's counters as read on Dec 16, 2026, and traffic of the same size per
# scrape. Every scrape adds a different number of bytes, so a total that misses or
# repeats any one of them changes.
FIRST = {"received": 55_870_697_354, "sent": 328_804_607_557}
STEPS = tuple(180_000_007 + 4_000_037 * i * i for i in range(12))
RECEIVED = "sensor.unifi_dream_machine_data_received"
SENT = "sensor.unifi_dream_machine_data_sent"


def panel(title):
    (found,) = [p for p in json.loads(DASHBOARD.read_text())["panels"] if p["title"] == title]
    return found


def query(title, legend=""):
    (expr,) = [t["expr"] for t in panel(title)["targets"] if t["legendFormat"] == legend]
    return expr


class Store:
    """A VictoriaMetrics of the version and query limits that run in the cluster."""

    def __init__(self):
        settings = VMSINGLE.read_text()
        version = re.search(r"^    tag: (v\S+)$", settings, re.M)[1]
        limits = [f"-{name}={value}" for name, value in re.findall(r'^    (search\.\w+): "?([^"\n]+)"?$', settings, re.M)]
        self.container = subprocess.run(
            ["docker", "run", "-d", "--rm", "-p", "127.0.0.1::8428", f"victoriametrics/victoria-metrics:{version}",
             "-retentionPeriod=100y", "-search.latencyOffset=0s",
             *limits],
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

    def write(self, series):
        """series is a list of (name, entity, {timestamp: value})."""
        lines = [
            json.dumps({"metric": {"__name__": name, "entity": entity},
                        "values": list(points.values()), "timestamps": [t * 1000 for t in points]})
            for name, entity, points in series if points
        ]
        urllib.request.urlopen(f"{self.url}/api/v1/import", "\n".join(lines).encode(), timeout=60)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)

    def _get(self, path, **parameters):
        url = f"{self.url}{path}?{urllib.parse.urlencode(parameters)}"
        with urllib.request.urlopen(url, timeout=60) as response:
            return json.load(response)["data"]["result"]

    def at(self, expr, when, window):
        """The value a stat panel shows for a time range of window seconds ending at when."""
        result = self._get("/api/v1/query", query=expr.replace("$__range", f"{window}s"), time=when)
        return float(result[0]["value"][1]) if result else None

    def over(self, expr, start, end, step):
        """The points a graph panel draws, by their timestamp."""
        expr = expr.replace("$__interval", f"{step}s")
        result = self._get("/api/v1/query_range", query=expr, start=start, end=end, step=step)
        return {int(t): float(v) for series in result for t, v in series["values"]}


class DataUsed(unittest.TestCase):
    """The data used in the chosen time range is the sum of what the router's
    byte counters added in it, across restarts and missed readings."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_totals_equal_the_bytes_counted_across_restarts_and_gaps(self):
        """Every placement of one router restart and one stretch of missed scrapes
        in 12 scrapes, the stretch also 6 hours long."""
        scrapes = len(STEPS)
        restarts = [None, *range(1, scrapes)]
        # A gap is (first missed scrape, how many are missed, hours it lasts).
        gaps = [(None, 0, 0)]
        gaps += [(first, missed, 0) for first in range(1, scrapes - 1) for missed in range(1, scrapes - first)]
        gaps += [(first, 1, 6) for first in range(1, scrapes - 1)]
        # Early enough that the last case is still in the past.
        start = 1_600_000_080
        series, cases = [], []
        for number, (restart, (first, missed, hours)) in enumerate((r, g) for r in restarts for g in gaps):
            # Cases are two days apart, so no query of one sees another.
            begin = start + number * 2 * 86400
            counters = {RECEIVED: {}, SENT: {}}
            values = {RECEIVED: FIRST["received"], SENT: FIRST["sent"]}
            when, previous = begin, {}
            # The bytes each reading after the first adds: (when, entity, bytes, seconds since the last reading).
            added = []
            for i in range(scrapes):
                for entity, step in ((RECEIVED, STEPS[i]), (SENT, STEPS[-1 - i])):
                    values[entity] = step if i == restart else values[entity] + step
                    if first is not None and first <= i < first + missed:
                        continue
                    if entity in previous:
                        # After a restart the counter holds only the bytes since then.
                        earlier, value = previous[entity]
                        delta = values[entity] - value
                        added.append((when, entity, delta if delta >= 0 else values[entity], when - earlier))
                    previous[entity] = (when, values[entity])
                    counters[entity][when] = values[entity]
                when += SCRAPE
                if hours and i == first:
                    when += hours * 3600
            series += [("homeassistant_sensor_data_size_b", e, p) for e, p in counters.items()]
            cases.append(((restart, first, missed, hours), begin, when, added))
        self.store.write(series)

        wrong = []
        for case, begin, end, added in cases:
            window = end - begin + SCRAPE
            counted = {entity: sum(d for _, e, d, _ in added if e == entity) for entity in (RECEIVED, SENT)}
            total = counted[RECEIVED] + counted[SENT]
            got = {
                "Downloaded": self.store.at(query("Downloaded"), end, window),
                "Uploaded": self.store.at(query("Uploaded"), end, window),
                "Total used": self.store.at(query("Total used"), end, window),
            }
            expected = {"Downloaded": counted[RECEIVED], "Uploaded": counted[SENT], "Total used": total}
            running = self.store.over(query("Data used so far", "Downloaded and uploaded"), begin, end, SCRAPE)
            got["Data used so far"] = running[max(running)] if running else None
            expected["Data used so far"] = total
            differ = {k: (expected[k], got[k]) for k in got if got[k] != expected[k]}
            # A time range that starts after the first reading counts only the
            # bytes between readings inside it.
            since_start = begin + scrapes // 2 * SCRAPE - 1
            expected_part = sum(d for when, _, d, since in added if when - since > since_start)
            part = self.store.at(query("Total used"), end, end - since_start)
            if part != (expected_part if any(when - since > since_start for when, _, _, since in added) else None):
                differ["Total used, later range"] = (expected_part, part)
            if differ:
                wrong.append((case, differ))
        self.assertEqual(wrong, [], f"{len(wrong)} of {len(cases)} cases (restart, gap start, missed, hours)")


class DataUsedOnRefresh(unittest.TestCase):
    """The same intent on an open dashboard: each refresh reads on top of what
    VictoriaMetrics kept from the one before."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_the_running_total_keeps_the_bytes_moved_while_readings_were_missing(self):
        """Readings stop for 15 minutes, as when Home Assistant is down, while
        the line carries 90 GB."""
        start = 1_700_000_040
        before = {start + i * SCRAPE: FIRST["sent"] + i * STEPS[0] for i in range(10)}
        back = start + 24 * SCRAPE
        after = {back + i * SCRAPE: before[start + 9 * SCRAPE] + 90_000_000_000 + i * STEPS[0] for i in range(10)}
        flat = {t: FIRST["received"] for t in [*before, *after]}

        def line(until):
            return self.store.over(query("Data used so far", "Downloaded and uploaded"), start, until, SCRAPE)

        self.store.write([("homeassistant_sensor_data_size_b", SENT, before),
                          ("homeassistant_sensor_data_size_b", RECEIVED, {t: flat[t] for t in before})])
        # The dashboard refreshes while the readings are missing.
        line(back - SCRAPE)
        self.store.write([("homeassistant_sensor_data_size_b", SENT, after),
                          ("homeassistant_sensor_data_size_b", RECEIVED, {t: flat[t] for t in after})])
        self.assertEqual(line(back + 9 * SCRAPE)[back + 9 * SCRAPE], after[back + 9 * SCRAPE] - before[start])


class BusyTests(unittest.TestCase):
    """A speed test is busy when other traffic averaged over 50 Mbps in the 10
    minutes before it. The test's own traffic does not count. A slow busy test is
    no sign of a limit, so only quiet tests are set against the data used."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_a_test_is_busy_only_when_other_traffic_filled_the_line_before_it(self):
        start = 1_700_000_040
        hours = 4
        tests = {start + 3600: 815.5, start + 2 * 3600: 402.25, start + 3 * 3600: 798.75}
        # 400 Mbps of other traffic in the quarter hour before the second test.
        busy_from, busy_to = start + 2 * 3600 - 900, start + 2 * 3600 - 60
        # 47 Mbps of other traffic before the third, which stays quiet.
        steady_from, steady_to = start + 3 * 3600 - 1200, start + 3 * 3600
        received, value = {}, FIRST["received"]
        for t in range(start, start + hours * 3600, SCRAPE):
            # An idle house: 2 Mbps.
            value += 15_000_000
            if busy_from <= t < busy_to:
                value += 400_000_000 // 8 * SCRAPE
            if steady_from <= t < steady_to:
                value += 47_000_000 // 8 * SCRAPE
            # A test moves about 560 MB itself (the median of 254 tests), which
            # would lift the third one over 50 Mbps if it counted.
            if t in tests:
                value += 560_000_000
            received[t] = value
        download, current = {}, 790.0
        for t in range(start, start + hours * 3600, SCRAPE):
            current = tests.get(t, current)
            download[t] = current
        sent = {t: FIRST["sent"] for t in received}
        # The upload result of each test, taken at the same moments.
        uploads = {790.0: 540.0, 815.5: 571.25, 402.25: 160.5, 798.75: 548.5}
        upload = {t: uploads[v] for t, v in download.items()}
        rate = "homeassistant_sensor_data_rate_mbit_per_s"
        self.store.write([
            ("homeassistant_sensor_data_size_b", RECEIVED, received),
            ("homeassistant_sensor_data_size_b", SENT, sent),
            (rate, "sensor.speedtest_download", download),
            (rate, "sensor.speedtest_upload", upload),
        ])
        first, last = start + 1800, start + hours * 3600 - SCRAPE

        def results(title, legend):
            points = self.store.over(query(title, legend), first, last, 300)
            return sorted(points.values())

        self.assertEqual(results("Speed tests", "Download test"), [798.75, 815.5])
        self.assertEqual(results("Speed tests", "Download test, line busy"), [402.25])
        self.assertEqual(results("Speed tests", "Upload test"), [548.5, 571.25])
        self.assertEqual(results("Speed tests", "Upload test, line busy"), [160.5])
        self.assertEqual(results("Speed against data used", "Download"), [798.75, 815.5])
        self.assertEqual(results("Speed against data used", "Upload"), [548.5, 571.25])


class LongRanges(unittest.TestCase):
    """Speed over time and data used are drawn for any time range the metrics
    are kept for."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_every_query_answers_over_90_days_and_the_whole_retention(self):
        years = int(re.search(r'^  retentionPeriod: "(\d+)y"$', VMSINGLE.read_text(), re.M)[1])
        # A whole day, so that the last point of a day-long step is at it.
        end = 1_700_006_400
        readings = {end - 3600 + i * SCRAPE: FIRST["sent"] + i * STEPS[0] for i in range(61)}
        rate = "homeassistant_sensor_data_rate_mbit_per_s"
        self.store.write([
            ("homeassistant_sensor_data_size_b", SENT, readings),
            ("homeassistant_sensor_data_size_b", RECEIVED, {t: FIRST["received"] for t in readings}),
            (rate, "sensor.speedtest_download", {t: 815.5 if t < end - 1800 else 798.75 for t in readings}),
        ])
        targets = [(p["title"], t["legendFormat"], t["expr"], t["instant"])
                   for p in json.loads(DASHBOARD.read_text())["panels"] for t in p.get("targets", [])]
        for days, step in ((90, 7200), (years * 365, 86400)):
            window = days * 86400
            for title, legend, expr, instant in targets:
                expr = (expr.replace("$__rate_interval", f"{step}s").replace("$plan_mbps", "1000")
                        .replace("$datasource", ""))
                with self.subTest(days=days, panel=title, legend=legend):
                    if instant:
                        self.store.at(expr, end, window)
                    else:
                        self.store.over(expr.replace("$__range", f"{window}s"), end - window, end, step)
            with self.subTest(days=days, panel="Data used so far, last point"):
                line = self.store.over(query("Data used so far", "Downloaded and uploaded"),
                                       end - window // step * step, end, step)
                self.assertEqual(line[max(line)], 60 * STEPS[0])


if __name__ == "__main__":
    unittest.main()
