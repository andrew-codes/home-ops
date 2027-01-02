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
from pathlib import Path

import leftovers
from victoria_metrics import VictoriaMetrics

leftovers.begin()

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/infinitary-computers.json"
RULE = ROOT / "deployments/production/alerting/windows-dev-disk-vmrules.yaml"
GIB = 1024 ** 3
DAY = 86400
# A midnight. The store does not care whose: Grafana asks for the viewer's.
MIDNIGHT = 1_700_006_400
SIZE = 400 * GIB
KINDS = ((), ("total",), ("used",), ("total", "used"))
# Free space in GiB at each of the four readings, all under the alert's line.
FREE = (70, 60, 50, 40)


def write(store, cases, times, computer):
    """One series pair per case: at times[i], the figures that case has there."""
    lines = []
    for number, case in enumerate(cases):
        labels = {"computer": computer(number), "computer_id": str(number)}
        for name in ("total", "used"):
            points = [(t, SIZE if name == "total" else SIZE - free * GIB)
                      for t, kind, free in zip(times, case, FREE) if name in kind]
            if points:
                lines.append(json.dumps({"metric": {"__name__": f"infinitary_computer_disk_{name}_bytes", **labels},
                                         "values": [v for _, v in points],
                                         "timestamps": [t * 1000 for t, _ in points]}))
    urllib.request.urlopen(f"{store.url}/api/v1/import", "\n".join(lines).encode(), timeout=60)
    urllib.request.urlopen(f"{store.url}/internal/force_flush", timeout=30)


class MissingReadings(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store = VictoriaMetrics(cls.addClassCleanup)
        cls.cases = list(itertools.product(KINDS, repeat=4))

    def test_a_days_bar_holds_only_pairs_read_in_that_day(self):
        # Two readings each side of the midnight between two days, as close as 30 seconds to it.
        times = [MIDNIGHT + offset for offset in (-90, -30, 30, 90)]
        write(self.store, self.cases, times, lambda n: f"day-{n}")
        (panel,) = [p for p in json.loads(DASHBOARD.read_text())["panels"]
                    if p["title"] == "Daily minimum free space"]
        # Grafana's daily points: the midnights around the two days and the ones beyond them.
        result = self.store.get("/api/v1/query_range", query=panel["targets"][0]["expr"].replace("$computer", "day-.*"),
                                start=MIDNIGHT - 2 * DAY, end=MIDNIGHT + DAY, step=DAY)
        found = {(s["metric"]["computer"], int(t)): float(v) / GIB for s in result for t, v in s["values"]}
        expected = {}
        for number, case in enumerate(self.cases):
            for time, kind, free in zip(times, case, FREE):
                if len(kind) == 2:
                    # A point covers the day that starts at it.
                    key = (f"day-{number}", MIDNIGHT - DAY if time <= MIDNIGHT else MIDNIGHT)
                    expected[key] = min(expected.get(key, free), free)
        self.assertEqual(found, expected)

    def test_the_alert_sees_only_a_pair_read_together_in_the_last_90_seconds(self):
        now = MIDNIGHT + 10 * DAY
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
