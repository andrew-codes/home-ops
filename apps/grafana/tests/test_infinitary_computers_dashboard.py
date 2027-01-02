"""A missing reading is never a reading: checks, in VictoriaMetrics, the queries of the Infinitary
computers dashboard's daily minimum free space panel and of the windows-dev disk alert.
Needs docker. The dashboard's other panels are checked in resources/firstmate-vm.

Each check runs every way four readings can be there: nothing, the size only, the used figure
only, or both."""

import itertools
import json
import re
import unittest
import urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import leftovers
from victoria_metrics import VictoriaMetrics

leftovers.begin()

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/infinitary-computers.json"
RULE = ROOT / "deployments/production/alerting/windows-dev-disk-vmrules.yaml"
GIB = 1024 ** 3
HOUR = 3600
DAY = 24 * HOUR
NEW_YORK = ZoneInfo("America/New_York")
# An ordinary New York midnight, and those that start and end the 23-hour and the 25-hour day.
MIDNIGHTS = [int(datetime(*day, tzinfo=NEW_YORK).timestamp())
             for day in ((2026, 1, 15), (2026, 3, 8), (2026, 3, 9), (2026, 11, 1), (2026, 11, 2))]
SIZE = 400 * GIB
KINDS = ((), ("total",), ("used",), ("total", "used"))
# Free space in GiB at each of the four readings, all under the alert's line.
FREE = (70, 60, 50, 40)


def write(store, cases, times, computer, frees=FREE):
    """One series pair per case: at times[i], the figures that case has there."""
    lines = []
    for number, case in enumerate(cases):
        labels = {"computer": computer(number), "computer_id": str(number)}
        for name in ("total", "used"):
            points = [(t, SIZE if name == "total" else SIZE - free * GIB)
                      for t, kind, free in zip(times, case, frees) if name in kind]
            if points:
                lines.append(json.dumps({"metric": {"__name__": f"infinitary_computer_disk_{name}_bytes", **labels},
                                         "values": [v for _, v in points],
                                         "timestamps": [round(t * 1000) for t, _ in points]}))
    urllib.request.urlopen(f"{store.url}/api/v1/import", "\n".join(lines).encode(), timeout=60)
    urllib.request.urlopen(f"{store.url}/internal/force_flush", timeout=30)


def new_york_midnight(time):
    return int(datetime.fromtimestamp(time, NEW_YORK).replace(hour=0, minute=0, second=0, microsecond=0).timestamp())


class MissingReadings(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store = VictoriaMetrics(cls.addClassCleanup)
        cls.cases = list(itertools.product(KINDS, repeat=4))

    def test_a_days_bar_holds_only_pairs_read_in_that_new_york_day(self):
        (panel,) = [p for p in json.loads(DASHBOARD.read_text())["panels"]
                    if p["title"] == "Daily minimum free space"]
        # Only an hourly step reaches every New York midnight. Up to a year, the longest absolute range
        # the panel says it shows, neither maxDataPoints nor Grafana's own limit of 11000 points widens it.
        self.assertEqual(panel["interval"], "1h")
        self.assertLessEqual(365 * DAY / min(panel["maxDataPoints"], 11000), HOUR)
        # The store refuses a query over the cluster's limits, so a year must be within them.
        self.store.get("/api/v1/query_range", query=panel["targets"][0]["expr"].replace("$computer", ".*"),
                       start=MIDNIGHTS[-1] - 365 * DAY, end=MIDNIGHTS[-1], step=HOUR)
        for number_of_midnight, midnight in enumerate(MIDNIGHTS):
            # Readings as close as a millisecond before the midnight and on it. The last two are as
            # close as the sender can make them, and the earlier one is the lower.
            times = [midnight + offset for offset in (-0.001, 0, 32, 37)]
            frees = (70, 60, 40, 50)
            prefix = f"day{number_of_midnight}-"
            write(self.store, self.cases, times, lambda n: f"{prefix}{n}", frees)
            result = self.store.get("/api/v1/query_range",
                                    query=panel["targets"][0]["expr"].replace("$computer", f"{prefix}.*"),
                                    start=midnight - 2 * DAY, end=midnight + 2 * DAY, step=HOUR)
            found = {(s["metric"]["computer"], int(t)): float(v) / GIB for s in result for t, v in s["values"]}
            expected = {}
            for number, case in enumerate(self.cases):
                for time, kind, free in zip(times, case, frees):
                    if len(kind) == 2:
                        # A point covers the New York day that starts at it.
                        key = (f"{prefix}{number}", new_york_midnight(time))
                        expected[key] = min(expected.get(key, free), free)
            with self.subTest(midnight=datetime.fromtimestamp(midnight, NEW_YORK).isoformat()):
                self.assertEqual(found, expected)

    def test_the_alert_sees_only_a_pair_read_together_in_the_last_90_seconds(self):
        now = MIDNIGHTS[0] + 10 * DAY
        times = [now - age for age in (180, 120, 60, 0)]
        write(self.store, self.cases, times, lambda n: "windows-dev")
        rule = RULE.read_text()
        expr = " ".join(line.strip() for line in re.search(r"expr: >-\n(.*?)\n\s+for:", rule, re.S)[1].splitlines())
        # The last of the readings, and moments after it as they stop.
        for later in (0, 29, 31, 60, 120, 299):
            with self.subTest(seconds_after=later):
                at = now + later
                # step is what vmalert sends with each rule query.
                result = self.store.get("/api/v1/query", query=expr, time=at, step="5m")
                found = {int(s["metric"]["computer_id"]): float(s["value"][1]) / GIB for s in result}
                expected = {}
                for number, case in enumerate(self.cases):
                    last = {}
                    for time, kind, free in zip(times, case, FREE):
                        for name in kind:
                            if at - time < 90:
                                last[name] = (time, free)
                    if len(last) == 2 and last["total"][0] == last["used"][0]:
                        expected[number] = last["used"][1]
                self.assertEqual(found, expected)


if __name__ == "__main__":
    unittest.main()
