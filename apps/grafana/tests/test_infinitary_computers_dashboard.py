"""Runs the Infinitary computers dashboard's daily minimum free space query in VictoriaMetrics.
Needs docker. The dashboard's other panels are checked in resources/firstmate-vm."""

import json
import unittest
import urllib.request
from pathlib import Path

import leftovers
from victoria_metrics import VictoriaMetrics

leftovers.begin()

DASHBOARD = Path(__file__).resolve().parents[3] / "deployments/base/grafana/dashboards/infinitary-computers.json"
GIB = 1024 ** 3
DAY = 86400


class DailyMinimumFreeSpace(unittest.TestCase):
    """Each bar is the least free space read in its day, and a day with no reading has none."""

    def test_the_lowest_reading_of_each_day_and_nothing_for_a_missing_day(self):
        store = VictoriaMetrics(self.addCleanup)
        (panel,) = [p for p in json.loads(DASHBOARD.read_text())["panels"]
                    if p["title"] == "Daily minimum free space"]
        # A midnight. Readings every minute for an hour around noon of the first and third day.
        start = 1_700_006_400
        free = {"windows-dev": {0: [150, 90, 120], 2: [130, 79, 200]}, "firstmate": {0: [50], 2: [60]}}
        lines = []
        for computer, days in free.items():
            for day, levels in days.items():
                for minute in range(60):
                    when = start + day * DAY + DAY // 2 + minute * 60
                    level = levels[minute * len(levels) // 60]
                    for name, value in (("total", 400 * GIB), ("used", (400 - level) * GIB)):
                        lines.append(json.dumps({
                            "metric": {"__name__": f"infinitary_computer_disk_{name}_bytes",
                                       "computer": computer, "computer_id": computer},
                            "values": [value], "timestamps": [when * 1000]}))
        urllib.request.urlopen(f"{store.url}/api/v1/import", "\n".join(lines).encode(), timeout=60)
        urllib.request.urlopen(f"{store.url}/internal/force_flush", timeout=30)

        result = store.get("/api/v1/query_range", query=panel["targets"][0]["expr"].replace("$computer", ".*"),
                           start=start + DAY, end=start + 3 * DAY, step=DAY)
        found = {s["metric"]["computer"]: {(int(t) - start) // DAY: float(v) / GIB for t, v in s["values"]}
                 for s in result}
        # The point at a midnight covers the day before it.
        self.assertEqual(found, {"windows-dev": {1: 90, 3: 79}, "firstmate": {1: 50, 3: 60}})


if __name__ == "__main__":
    unittest.main()
