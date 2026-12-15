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


def scenario(repository, case, runs, velero_restarts=(), exporter_replaced=(), labelled_from=0):
    """One repository's series, and the panel's line and the duration of each run
    it must count there. kube-state-metrics exports the repository label from
    labelled_from on."""
    series, counted = [], []

    def add(name, labels, value_at):
        values = samples(value_at)
        if not re.fullmatch(r"_x\d+", values):
            labels = ",".join(f'{k}="{v}"' for k, v in labels.items())
            series.append({"series": f"{name}{{{labels}}}", "values": values})

    for start, finish, ok in runs:
        # Velero's name for the Job: its start in milliseconds, which keeps two
        # repositories apart, after "repo" when the whole name passes 63 characters.
        job_name = f"{repository}-maintain-job-{EPOCH + start}{case:03}"
        if len(job_name) > 63:
            job_name = f"repo-maintain-job-{EPOCH + start}{case:03}"
        job = {"namespace": "velero", "job_name": job_name}
        for pod in range(len(exporter_replaced) + 1):
            exported = lambda t, since: (
                since <= t < start + KEPT_FOR and sum(r <= t for r in exporter_replaced) == pod
            )
            labels = {**job, "instance": f"kube-state-metrics-{pod}"}
            add("kube_job_created", labels, lambda t: EPOCH + start if exported(t, start) else None)
            add(
                "kube_job_labels",
                {**labels, "label_velero_io_repo_name": repository},
                lambda t: 1 if exported(t, max(start, labelled_from)) else None,
            )
            # Kubernetes sets a completion time only on a Job that succeeded.
            if ok:
                add(
                    "kube_job_status_completion_time",
                    labels,
                    lambda t: EPOCH + finish if exported(t, finish) else None,
                )
        if ok and finish > END - WEEK:
            first_labelled_scrape = -(-labelled_from // SCRAPE) * SCRAPE
            labelled = first_labelled_scrape < start + KEPT_FOR and first_labelled_scrape <= END
            named = labelled or len(repository) <= 36
            counted.append((repository if named else "unattributed", finish - start))

    def observed(t):
        """The durations in Velero's own histogram: since its last restart, and
        without a run that was under way at a restart."""
        since = max([r for r in velero_restarts if r <= t], default=0)
        return [f - s for s, f, ok in runs if ok and s >= since and f <= t]

    for name, total in (("sum", sum), ("count", len)):
        add(
            f"velero_repo_maintenance_duration_seconds_{name}",
            {"repository_name": repository},
            lambda t: total(observed(t)) or None,
        )
    return series, counted


def means(counted):
    """The panel's lines for the runs it counts."""
    lines = {}
    for line, duration in counted:
        lines.setdefault(line, []).append(duration)
    return {line: sum(durations) / len(durations) for line, durations in lines.items()}


class RepositoryMaintenanceDuration(unittest.TestCase):
    def assert_panel_shows(self, tests):
        """Runs the panel's query once for each (series, lines) pair."""
        query = panel_query("Repository maintenance duration")
        # vmalert-tool refuses a test without a rule group.
        rules = {"groups": [{"name": "panel", "rules": [{"record": "panel", "expr": query}]}]}
        unittest_file = {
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
                            "exp_samples": [
                                {"labels": f'{{repository_name="{line}"}}', "value": mean}
                                for line, mean in lines.items()
                            ],
                        }
                    ],
                }
                for series, lines in tests
            ],
        }
        version = re.search(r"^    tag: (v\S+)$", VMSINGLE.read_text(), re.M)[1]
        with tempfile.TemporaryDirectory() as work:
            # The container's user must be able to read the mount.
            Path(work).chmod(0o755)
            (Path(work) / "rules.json").write_text(json.dumps(rules))
            (Path(work) / "velero.test.json").write_text(json.dumps(unittest_file))
            run = subprocess.run(
                ["docker", "run", "--rm", "-v", f"{work}:/work:ro", f"victoriametrics/vmalert-tool:{version}",
                 "unittest", "--files=/work/velero.test.json"],
                capture_output=True,
                text=True,
            )
        output = run.stdout + run.stderr
        # vmalert-tool prints every line of both sides, so name only those that differ.
        sides = [
            set(re.findall(r"{.*?} [^],\s]+", side)) for side in re.findall(r"^ +(?:exp|got): (.*)", output, re.M)
        ]
        differ = [f"expected {sorted(e - g)}, got {sorted(g - e)}" for e, g in zip(sides[::2], sides[1::2]) if e != g]
        self.assertEqual(run.returncode, 0, ("\n".join(differ) or output)[:4000])

    def test_mean_counts_each_finished_run_of_the_last_7_days_once(self):
        """The panel shows the real mean duration of the maintenance runs of the
        last 7 days, across restarts of Velero and kube-state-metrics."""
        cases = itertools.product(
            FIRST_FINISH, itertools.product(EVENTS, repeat=2), itertools.product((True, False), repeat=3)
        )
        # The chart's own Job in the same namespace is not a maintenance run.
        upgrade = '{namespace="velero",job_name="velero-upgrade-crds",instance="kube-state-metrics-0"}'
        upgraded = EPOCH + END - 3600
        series = [
            {"series": f"kube_job_created{upgrade}", "values": f"_x{END // SCRAPE - 2} {upgraded - 4}x1"},
            {"series": f"kube_job_status_completion_time{upgrade}", "values": f"_x{END // SCRAPE - 2} {upgraded}x1"},
            {"series": f"kube_job_labels{upgrade}", "values": f"_x{END // SCRAPE - 2} 1x1"},
        ]
        counted = []
        for case, (first, events, succeeded) in enumerate(cases):
            runs = []
            for i, (duration, ok) in enumerate(zip(DURATIONS, succeeded)):
                finish = FIRST_FINISH[first] + i * EVERY
                runs.append((finish - duration, finish, ok))
            restarts = {"velero": [], "kube-state-metrics": []}
            for event, (start, _, _) in zip(events, runs[1:]):
                if event != "nothing":
                    pod, when = event.split()
                    # One second after the scrape that sees the run under way.
                    scrape_in_run = (start // SCRAPE + 1) * SCRAPE
                    restarts[pod].append(scrape_in_run + 1 if when == "during" else start - EVERY // 2)
            # Each case is a repository of its own.
            case_series, case_counted = scenario(
                f"app-{case:03}-backblaze-kopia", case, runs, restarts["velero"], restarts["kube-state-metrics"]
            )
            series += case_series
            counted += case_counted
        self.assert_panel_shows([(series, means(counted))])

    def test_repositories_with_long_names_keep_separate_means(self):
        """The panel shows a mean for each repository whose name Velero leaves out
        of the Job name, and the runs whose label was never exported apart from
        them, at whichever run kube-state-metrics starts to export the label."""
        # Three repositories whose runs take turns, for twice as many runs as
        # Velero keeps Jobs. The first two share the Job name prefix "repo".
        repositories = {
            "home-assistant-database-backblaze-kopia": (8, 11, 9, 14, 8, 12),
            "home-assistant-documents-backblaze-kopia": (17, 13, 21, 16, 19, 15),
            "default-backblaze-kopia": (10, 12, 11, 13, 10, 12),
        }
        first = END - 8 * EVERY
        # From before the first run to after the last scrape, so always to never.
        tests = []
        for labelled_from in range(first - EVERY, END + EVERY, EVERY // 2):
            series, counted = [], []
            for case, (repository, durations) in enumerate(repositories.items()):
                finishes = range(first + case * EVERY // 3, END, EVERY)
                runs = [(finish - duration, finish, True) for finish, duration in zip(finishes, durations)]
                repository_series, repository_counted = scenario(
                    repository, case, runs, exporter_replaced=[labelled_from], labelled_from=labelled_from
                )
                series += repository_series
                counted += repository_counted
            tests.append((series, means(counted)))
        self.assert_panel_shows(tests)


if __name__ == "__main__":
    unittest.main()
