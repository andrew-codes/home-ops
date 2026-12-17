"""Runs the Internet (WAN) dashboard's own queries in VictoriaMetrics. Needs docker."""

import json
import re
import subprocess
import tempfile
import time
import unittest
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/wan.json"
VMSINGLE = ROOT / "deployments/base/metrics/vmsingle.yaml"
SCRAPES = ROOT / "deployments/base/metrics/helm-release.yaml"

SCRAPE = 60
# The router's counters as read on Dec 16, 2026, and traffic of the same size per
# scrape. Every scrape adds a different number of bytes, so a total that misses or
# repeats any one of them changes.
FIRST = {"received": 55_870_697_354, "sent": 328_804_607_557}
STEPS = tuple(180_000_007 + 4_000_037 * i * i for i in range(12))
RECEIVED = "unpoller_device_wan_receive_bytes_total"
SENT = "unpoller_device_wan_transmit_bytes_total"
LINK = "unpoller_device_wan_speed_bps"
DOWNLOAD = "unpoller_speedtest_download_mbps"
UPLOAD = "unpoller_speedtest_upload_mbps"
# In milliseconds, whatever the name says.
TESTED = "unpoller_speedtest_timestamp_seconds"
# The labels UnPoller 5.12.0 puts on the gateway's internet port in use, on its
# speed test and on the speed test of the second port, which is down.
WAN = {"name": "UDM-Pro", "port": "eth8", "tag": ""}
TEST = {"site_name": "Default (default)", "wan_group": "WAN", "wan_interface": "eth8"}
SPARE = {"site_name": "Default (default)", "wan_group": "WAN2", "wan_interface": "eth9"}


def panel(title):
    (found,) = [p for p in json.loads(DASHBOARD.read_text())["panels"] if p["title"] == title]
    return found


def query(title, legend=""):
    (expr,) = [t["expr"] for t in panel(title)["targets"] if t["legendFormat"] == legend]
    return expr


class Store:
    """A VictoriaMetrics of the version and query limits that run in the cluster.
    It stores only what the cluster's UnPoller scrape job keeps."""

    def __init__(self):
        settings = VMSINGLE.read_text()
        version = re.search(r"^    tag: (v\S+)$", settings, re.M)[1]
        limits = [f"-{name}={value}" for name, value in re.findall(r'^    (search\.\w+): "?([^"\n]+)"?$', settings, re.M)]
        job = SCRAPES.read_text().split('- job_name: "unpoller"')[1].split("- job_name:")[0]
        (keep,) = re.findall(r'^ +regex: "(.+)"$', job, re.M)
        relabel = tempfile.NamedTemporaryFile("w", suffix=".yaml")
        relabel.write(f"- source_labels: [__name__]\n  regex: '{keep}'\n  action: keep\n")
        relabel.flush()
        Path(relabel.name).chmod(0o644)
        self.relabel = relabel
        self.container = subprocess.run(
            ["docker", "run", "-d", "--rm", "-p", "127.0.0.1::8428", "-v", f"{relabel.name}:/relabel.yaml:ro",
             f"victoriametrics/victoria-metrics:{version}",
             "-retentionPeriod=100y", "-search.latencyOffset=0s", "-relabelConfig=/relabel.yaml",
             # The cluster's readings arrive as they are made, so nothing there empties the
             # results a refresh reads. Old timestamps written here would.
             "-search.disableAutoCacheReset",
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
        self.relabel.close()

    def write(self, series):
        """series is a list of (name, labels, {timestamp: value})."""
        lines = [
            json.dumps({"metric": {"__name__": name, **labels},
                        "values": list(points.values()), "timestamps": [t * 1000 for t in points]})
            for name, labels, points in series if points
        ]
        urllib.request.urlopen(f"{self.url}/api/v1/import", "\n".join(lines).encode(), timeout=60)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)

    def end(self, series, at):
        """The marker the scrape stores for each series (name, labels) when the router
        cannot be read, then a merge, which is when this store changes what it returns
        for readings beside the marker."""
        def varint(n):
            out = b""
            while True:
                out += bytes([n & 0x7F | (0x80 if n >> 7 else 0)])
                n >>= 7
                if not n:
                    return out

        def sub(number, payload):
            return varint(number << 3 | 2) + varint(len(payload)) + payload

        stale_nan = 0x7FF0000000000002
        sample = bytes([0x09]) + stale_nan.to_bytes(8, "little") + bytes([0x10]) + varint(at * 1000)
        body = b""
        for name, labels in series:
            pairs = {"__name__": name, **labels}
            body += sub(1, b"".join(sub(1, sub(1, k.encode()) + sub(2, v.encode())) for k, v in sorted(pairs.items())) + sub(2, sample))
        # Snappy's literal form: a length, then the bytes after a 4 byte literal length.
        packed = varint(len(body)) + bytes([63 << 2]) + (len(body) - 1).to_bytes(4, "little") + body
        urllib.request.urlopen(urllib.request.Request(
            f"{self.url}/api/v1/write", packed,
            {"Content-Encoding": "snappy", "Content-Type": "application/x-protobuf"}), timeout=30)
        urllib.request.urlopen(f"{self.url}/internal/force_flush", timeout=30)
        urllib.request.urlopen(f"{self.url}/internal/force_merge", timeout=30)

    def wait_for(self, expr, when, holds):
        """The merge runs in the background: wait until the store returns what the test needs."""
        deadline = time.monotonic() + 60
        while True:
            result = self._get("/api/v1/query", query=expr, time=when)
            values = [float(v) for series in result for _, v in series["values"]]
            if holds(values):
                return
            if time.monotonic() > deadline:
                raise AssertionError(f"The store did not return the changed readings of {expr}: {values}")
            time.sleep(0.5)

    def _get(self, path, **parameters):
        url = f"{self.url}{path}?{urllib.parse.urlencode(parameters)}"
        with urllib.request.urlopen(url, timeout=60) as response:
            data = json.load(response)["data"]
        return data["result"] if isinstance(data, dict) else data

    def at(self, expr, when, window):
        """The value a stat panel shows for a time range of window seconds ending at when."""
        result = self._get("/api/v1/query", query=expr.replace("$__range", f"{window}s"), time=when)
        return float(result[0]["value"][1]) if result else None

    def over(self, expr, start, end, step):
        """The points a graph panel draws, by their timestamp."""
        expr = expr.replace("$__interval", f"{step}s").replace("$__rate_interval", f"{step}s")
        expr = expr.replace("$__range", f"{end - start}s").replace("$plan_mbps", "1000")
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
            series += [(e, WAN, p) for e, p in counters.items()]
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
        """Readings stop for 15 minutes, as when the router cannot be read,
        while the line carries 90 GB. The router exports the port once more for
        a tag, which must not count its bytes twice."""
        start = 1_700_000_040
        before = {start + i * SCRAPE: FIRST["sent"] + i * STEPS[0] for i in range(10)}
        back = start + 24 * SCRAPE
        after = {back + i * SCRAPE: before[start + 9 * SCRAPE] + 90_000_000_000 + i * STEPS[0] for i in range(10)}
        flat = {t: FIRST["received"] for t in [*before, *after]}

        def line(until):
            return self.store.over(query("Data used so far", "Downloaded and uploaded"), start, until, SCRAPE)

        tagged = {**WAN, "tag": "office"}

        def write(readings):
            self.store.write([(name, labels, points) for labels in (WAN, tagged)
                              for name, points in ((SENT, readings), (RECEIVED, {t: flat[t] for t in readings}))])

        write(before)
        # The dashboard refreshes while the readings are missing.
        line(back - SCRAPE)
        write(after)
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
        # The router holds the newest result and when it ran. The upload of the
        # fourth test did not finish, which reads 0.
        uploads = {815.5: 571.25, 402.25: 160.5, 798.75: 548.5, 790.0: 0.0}
        tests[start + 3 * 3600 + 1800] = 790.0
        download, upload, tested = {}, {}, {}
        ran, current = start - 86400, 777.5
        for t in range(start, start + hours * 3600, SCRAPE):
            if t in tests:
                ran, current = t, tests[t]
            # One reading is missed just before the third test is first seen.
            if t == start + 3 * 3600 - SCRAPE:
                continue
            download[t], tested[t] = current, ran * 1000 + 692
            # The first test's upload is still running at the first reading
            # that has its download.
            upload[t] = 0 if t == start + 3600 else uploads.get(current, 530.0)
        sent = {t: FIRST["sent"] for t in received}
        # The router tests the second port after the first and reads 0 for it.
        spare = {t: 0 for t in download}
        self.store.write([
            (RECEIVED, WAN, received),
            (SENT, WAN, sent),
            (LINK, WAN, {t: 1_000_000_000 for t in received}),
            (DOWNLOAD, TEST, download),
            (UPLOAD, TEST, upload),
            (TESTED, TEST, tested),
            (DOWNLOAD, SPARE, spare),
            (UPLOAD, SPARE, spare),
            (TESTED, SPARE, {t: v + 60_000 for t, v in tested.items()}),
        ])
        first, last = start + 1800, start + hours * 3600 - SCRAPE

        def results(title, legend):
            points = self.store.over(query(title, legend), first, last, 300)
            return sorted(points.values())

        self.assertEqual(results("Speed tests", "Download test"), [790.0, 798.75, 815.5])
        self.assertEqual(results("Speed tests", "Download test, line busy"), [402.25])
        self.assertEqual(results("Speed tests", "Upload test"), [548.5, 571.25])
        self.assertEqual(results("Speed tests", "Upload test, line busy"), [160.5])
        self.assertEqual(results("Speed against data used", "Download"), [790.0, 798.75, 815.5])
        self.assertEqual(results("Speed against data used", "Upload"), [548.5, 571.25])
        # The age is that of the port in use, not of the second port's newer time.
        self.assertAlmostEqual(self.store.at(query("Speed test age"), last, last - start),
                               last - (start + 3 * 3600 + 1800) - 0.692, places=3)


class OutageOnRefresh(unittest.TestCase):
    """A speed test is drawn once, also on an open dashboard that refreshed
    while the router could not be read."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_the_last_test_is_not_drawn_again_when_readings_return(self):
        # Both ends of each range sit on a whole 5 minute step, as Grafana sends
        # them: VictoriaMetrics keeps a refresh's points only then.
        start = 1_700_000_100
        ran = start + 5 * SCRAPE
        back = start + 90 * SCRAPE

        # Once an end marker is merged beside it, this store reads a test time 0.0002 high
        # when its milliseconds leave a remainder of 2 divided by 4, which 726 does.
        ran_ms = ran * 1000 + 726

        def write(times):
            self.store.write([
                (SENT, WAN, {t: FIRST["sent"] for t in times}),
                (RECEIVED, WAN, {t: FIRST["received"] for t in times}),
                (LINK, WAN, {t: 1_000_000_000 for t in times}),
                (DOWNLOAD, TEST, {t: 815.5 if t >= ran else 790.0 for t in times}),
                (TESTED, TEST, {t: ran_ms if t >= ran else (start - 86400) * 1000 for t in times}),
            ])

        def drawn(until):
            return self.store.over(query("Speed tests", "Download test"), start, until, 300)

        write(range(start, start + 15 * SCRAPE, SCRAPE))
        self.store.end([(SENT, WAN), (RECEIVED, WAN), (LINK, WAN), (DOWNLOAD, TEST), (TESTED, TEST)], start + 15 * SCRAPE)
        self.store.wait_for(TESTED + "[1h]", start + 15 * SCRAPE,
                            lambda values: ran_ms + 0.0002 in values)
        # The dashboard refreshes while the readings are missing.
        self.assertEqual(list(drawn(back - 5 * SCRAPE).values()), [815.5])
        write(range(back, back + 10 * SCRAPE, SCRAPE))
        self.assertEqual(list(drawn(back + 10 * SCRAPE).values()), [815.5])


class LongRanges(unittest.TestCase):
    """The dashboard answers for any time range the metrics are kept for."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_every_query_answers_over_90_days_and_the_whole_retention(self):
        years = int(re.search(r'^  retentionPeriod: "(\d+)y"$', VMSINGLE.read_text(), re.M)[1])
        # A whole day, so that the last point of a day-long step is at it.
        end = 1_700_006_400
        readings = {end - 3600 + i * SCRAPE: FIRST["sent"] + i * STEPS[0] for i in range(61)}
        self.store.write([
            (SENT, WAN, readings),
            (RECEIVED, WAN, {t: FIRST["received"] for t in readings}),
            (LINK, WAN, {t: 1_000_000_000 for t in readings}),
            (DOWNLOAD, TEST, {t: 815.5 for t in readings}),
            (TESTED, TEST, {t: (end - 3600) * 1000 for t in readings}),
        ])
        targets = [(p["title"], t["legendFormat"], t["expr"], t["instant"])
                   for p in json.loads(DASHBOARD.read_text())["panels"] for t in p.get("targets", [])]
        for days, step in ((90, 7200), (years * 365, 86400)):
            window = days * 86400
            for title, legend, expr, instant in targets:
                with self.subTest(days=days, panel=title, legend=legend):
                    if instant:
                        self.store.at(expr, end, window)
                    else:
                        self.store.over(expr, end - window, end, step)
            with self.subTest(days=days, panel="Data used so far, last point"):
                line = self.store.over(query("Data used so far", "Downloaded and uploaded"),
                                       end - window // step * step, end, step)
                self.assertEqual(line[max(line)], 60 * STEPS[0])


class StoredReadings(unittest.TestCase):
    """Only the internet connection's readings are kept: nothing about the
    devices on the network."""

    @classmethod
    def setUpClass(cls):
        cls.store = Store()
        cls.addClassCleanup(cls.store.stop)

    def test_readings_about_devices_on_the_network_are_not_stored(self):
        """Names UnPoller 5.12.0 exports for clients, leases, firewall rules,
        port forwards, switch ports and the gateway's uplink."""
        dropped = ["unpoller_client_receive_bytes_total", "unpoller_client_uptime_seconds",
                   "unpoller_dhcp_lease_end", "unpoller_firewall_rule_enabled",
                   "unpoller_port_forward_enabled", "unpoller_device_port_receive_bytes_total",
                   "unpoller_device_uplink_info", "unpoller_device_wan_receive_packets_total"]
        at = 1_700_000_040
        self.store.write([(name, {"name": "laptop", "mac": "00:00:5e:00:53:01"}, {at: 1}) for name in dropped]
                         + [(SENT, WAN, {at: 1})])
        stored = self.store._get("/api/v1/series", start=at - 60, **{"match[]": '{__name__!=""}'})
        self.assertEqual([s["__name__"] for s in stored], [SENT])


if __name__ == "__main__":
    unittest.main()
