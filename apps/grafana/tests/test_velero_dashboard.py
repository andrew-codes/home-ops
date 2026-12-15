"""Runs the Velero backups dashboard's own query in vmalert-tool. Needs docker."""

import itertools
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/velero.json"
VMSINGLE = ROOT / "deployments/base/metrics/vmsingle.yaml"

# vmalert-tool starts its clock at 2000-01-01T00:00:00Z.
EPOCH = 946684800
SCRAPE = 300
WEEK = 7 * 86400
# The panel is read 3 seconds after a scrape, so that each run below finishes 2 or
# 4 seconds after one and a scrape sees every run while it is under way.
END = WEEK + 4 * 3600 + 3
# Maintenance runs of the production repository: one every 65 minutes, with the
# shortest, a middle and the longest usual duration in seconds. Every subset has
# its own mean, so a missing run changes the result. A run that weighs more than
# another one changes it too, because their durations differ.
EVERY = 65 * 60
DURATIONS = (8, 13, 17)
# Velero keeps the last three Jobs, so each one is deleted after the third run
# that follows it.
KEPT_FOR = 3 * EVERY

# Which pod restarts around the second and the third run, and when.
EVENTS = (
    "nothing",
    "velero before",
    "velero during",
    "kube-state-metrics before",
    "kube-state-metrics during",
)
# When the first run finishes. The other two follow it, so in the first two cases
# every Job is deleted days before the panel is read.
FIRST_FINISH = {
    "just inside the 7 days": END - WEEK + 1,
    "just outside the 7 days": END - WEEK - 1,
    "in the last hours": END - 2 * EVERY - 601,
}


def panel_query(title):
    panels = json.loads(DASHBOARD.read_text())["panels"]
    (panel,) = [p for p in panels if p["title"] == title]
    (target,) = panel["targets"]
    return target["expr"]


def samples(value_at):
    """The scrapes from 0 to END in vmalert-tool's notation. A series that goes
    away gets one staleness marker, as vmagent writes it."""
    out, previous = [], None
    for value, group in itertools.groupby(value_at(t) for t in range(0, END + 1, SCRAPE)):
        count = len(list(group))
        if value is not None:
            out.append(f"{value}x{count - 1}" if count > 1 else f"{value}")
        else:
            if previous is not None:
                out.append("stale")
                count -= 1
            if count:
                out.append(f"_x{count}")
        previous = value
    return " ".join(out)


def scenario(repository, first_finish, events, succeeded):
    """One repository's series and the mean the panel must show for it."""
    runs = []
    for i, (duration, ok) in enumerate(zip(DURATIONS, succeeded)):
        finish = first_finish + i * EVERY
        runs.append((finish - duration, finish, ok))
    restarts = {"velero": [], "kube-state-metrics": []}
    for event, (start, _, _) in zip(events, runs[1:]):
        if event != "nothing":
            pod, when = event.split()
            # One second after the scrape that sees the run under way.
            scrape_in_run = (start // SCRAPE + 1) * SCRAPE
            restarts[pod].append(scrape_in_run + 1 if when == "during" else start - EVERY // 2)
    replaced, restarted = restarts["kube-state-metrics"], restarts["velero"]

    series = []

    def add(name, labels, value_at):
        values = samples(value_at)
        if not re.fullmatch(r"_x\d+", values):
            labels = ",".join(f'{k}="{v}"' for k, v in labels.items())
            series.append({"series": f"{name}{{{labels}}}", "values": values})

    for start, finish, ok in runs:
        job = {"namespace": "velero", "job_name": f"{repository}-maintain-job-{EPOCH + start}000"}
        for pod in range(len(replaced) + 1):
            exported = lambda t, since: (
                since <= t < start + KEPT_FOR and sum(r <= t for r in replaced) == pod
            )
            labels = {**job, "instance": f"kube-state-metrics-{pod}"}
            add("kube_job_created", labels, lambda t: EPOCH + start if exported(t, start) else None)
            # Kubernetes sets a completion time only on a Job that succeeded.
            if ok:
                add(
                    "kube_job_status_completion_time",
                    labels,
                    lambda t: EPOCH + finish if exported(t, finish) else None,
                )

    def observed(t):
        """The durations in Velero's own histogram: since its last restart, and
        without a run that was under way at a restart."""
        since = max([r for r in restarted if r <= t], default=0)
        return [f - s for s, f, ok in runs if ok and s >= since and f <= t]

    for name, total in (("sum", sum), ("count", len)):
        add(
            f"velero_repo_maintenance_duration_seconds_{name}",
            {"repository_name": repository},
            lambda t: total(observed(t)) or None,
        )

    counted = [f - s for s, f, ok in runs if ok and f > END - WEEK]
    return series, sum(counted) / len(counted) if counted else None


class RepositoryMaintenanceDuration(unittest.TestCase):
    def test_mean_counts_each_finished_run_of_the_last_7_days_once(self):
        """The panel shows the real mean duration of the maintenance runs of the
        last 7 days, across restarts of Velero and kube-state-metrics."""
        cases = list(
            itertools.product(
                FIRST_FINISH, itertools.product(EVENTS, repeat=2), itertools.product((True, False), repeat=3)
            )
        )
        # The chart's own Job in the same namespace is not a maintenance run.
        upgrade = '{namespace="velero",job_name="velero-upgrade-crds",instance="kube-state-metrics-0"}'
        upgraded = EPOCH + END - 3600
        series = [
            {"series": f"kube_job_created{upgrade}", "values": f"_x{END // SCRAPE - 2} {upgraded - 4}x1"},
            {"series": f"kube_job_status_completion_time{upgrade}", "values": f"_x{END // SCRAPE - 2} {upgraded}x1"},
        ]
        expected = []
        for first, events, succeeded in cases:
            # Each case is a repository of its own, named for what happens in it.
            results = " ".join("ok" if ok else "failed" for ok in succeeded)
            repository = f"first run {first}, restarts {' and '.join(events)}, runs {results}"
            case_series, mean = scenario(repository, FIRST_FINISH[first], events, succeeded)
            series += case_series
            if mean is not None:
                expected.append({"labels": f'{{repository_name="{repository}"}}', "value": mean})

        query = panel_query("Repository maintenance duration")
        # vmalert-tool refuses a test without a rule group.
        rules = {"groups": [{"name": "panel", "rules": [{"record": "panel", "expr": query}]}]}
        test = {
            "rule_files": ["rules.json"],
            "evaluation_interval": "1d",
            "tests": [
                {
                    "interval": f"{SCRAPE}s",
                    "input_series": series,
                    "metricsql_expr_test": [
                        {
                            "expr": query,
                            "eval_time": f"{END}s",
                            "exp_samples": expected,
                        }
                    ],
                }
            ],
        }
        version = re.search(r"^    tag: (v\S+)$", VMSINGLE.read_text(), re.M)[1]
        with tempfile.TemporaryDirectory() as work:
            # The container's user must be able to read the mount.
            Path(work).chmod(0o755)
            (Path(work) / "rules.json").write_text(json.dumps(rules))
            (Path(work) / "velero.test.json").write_text(json.dumps(test))
            run = subprocess.run(
                ["docker", "run", "--rm", "-v", f"{work}:/work:ro", f"victoriametrics/vmalert-tool:{version}",
                 "unittest", "--files=/work/velero.test.json"],
                capture_output=True,
                text=True,
            )
        self.assertEqual(run.returncode, 0, (run.stdout + run.stderr)[-4000:])


if __name__ == "__main__":
    unittest.main()
