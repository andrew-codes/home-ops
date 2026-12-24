"""Runs the Velero backups dashboard's own queries in vmalert-tool. Needs docker."""

import hashlib
import itertools
import json
import re
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

import leftovers

leftovers.begin()

ROOT = Path(__file__).resolve().parents[3]
DASHBOARD = ROOT / "deployments/base/grafana/dashboards/velero.json"
VMSINGLE = ROOT / "deployments/base/metrics/vmsingle.yaml"

# vmalert-tool starts its clock at 2000-01-01T00:00:00Z.
EPOCH = 946684800
SCRAPE = 300
WEEK = 7 * 86400
# The panels are read 3 seconds after a scrape, so that each successful run below
# finishes 2 or 4 seconds after one and a scrape sees every run while it is under
# way.
END = WEEK + 4 * 3600 + 3
# Maintenance runs of the production repository: one every 65 minutes, with the
# shortest, a middle and the longest usual duration in seconds. Every subset has
# its own mean, so a missing run changes the result. A run that weighs more than
# another one changes it too, because their durations differ.
EVERY = 65 * 60
DURATIONS = (8, 13, 17)
# Velero keeps the last three Jobs and the last three runs in its history, so each
# one goes away after the third run that follows it.
KEPT_FOR = 3 * EVERY
# How a run ends. Velero cannot create the Job of a run that is not started.
RESULTS = ("succeeded", "failed", "not started")
# The panels count a failed run from its start, 2 or 4 seconds after a scrape, so
# it has to be under way for longer than a scrape interval for a scrape to see it.
FAILED_AFTER = SCRAPE + 5
# From a Velero restart until Velero has recorded the run that it interrupted.
VELERO_BACK_AFTER = 120

# Which pod restarts around the second and the third run, and when.
EVENTS = (
    "nothing",
    "velero before",
    "velero during",
    "kube-state-metrics before",
    "kube-state-metrics during",
)
# The time from which the panels count the first run. The other two follow it, so in
# the first two cases every Job is deleted days before the panels are read.
FIRST_COUNTED_FROM = {
    "just inside the 7 days": END - WEEK + 1,
    "just outside the 7 days": END - WEEK - 1,
    "in the last hours": END - 2 * EVERY - 601,
}


def panel_queries(title):
    """The panel's queries by the legend of their lines."""
    panels = json.loads(DASHBOARD.read_text())["panels"]
    (panel,) = [p for p in panels if p["title"] == title]
    return {target["legendFormat"]: target["expr"] for target in panel["targets"]}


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
    """One repository's series, and the runs the panels must count there: the line
    and the duration of each success, and the number of failures.
    kube-state-metrics exports the repository label from labelled_from on."""
    series, successes, failures = [], [], 0
    # A Kubernetes label holds at most 63 characters, so Velero hashes a longer name.
    label = repository if len(repository) <= 63 else hashlib.sha3_224(repository.encode()).hexdigest()

    def add(name, labels, value_at):
        values = samples(value_at)
        if not re.fullmatch(r"_x\d+", values):
            labels = ",".join(f'{k}="{v}"' for k, v in labels.items())
            series.append({"series": f"{name}{{{labels}}}", "values": values})

    for start, finish, result in runs:
        ok = result == "succeeded"
        # Velero's name for the Job: its start in milliseconds, which keeps two
        # repositories apart, after "repo" when the whole name passes 63 characters.
        job_name = f"{repository}-maintain-job-{EPOCH + start}{case:03}"
        if len(job_name) > 63:
            job_name = f"repo-maintain-job-{EPOCH + start}{case:03}"
        # A run that finishes while Velero restarts enters the history when Velero
        # is back.
        interrupted = [r for r in velero_restarts if start < r <= finish]
        recorded = interrupted[-1] + VELERO_BACK_AFTER if interrupted else finish
        for pod in range(len(exporter_replaced) + 1):
            exported = lambda t, since: (
                since <= t < start + KEPT_FOR and sum(r <= t for r in exporter_replaced) == pod
            )
            instance = {"namespace": "velero", "instance": f"kube-state-metrics-{pod}"}
            add(
                "kube_velero_backuprepository_maintenance_start_timestamp_seconds",
                {
                    **instance,
                    "repository_name": repository,
                    "result": "Succeeded" if ok else "Failed",
                    "start_time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(EPOCH + start)),
                },
                lambda t: EPOCH + start if exported(t, recorded) else None,
            )
            if result == "not started":
                continue
            labels = {**instance, "job_name": job_name}
            add("kube_job_created", labels, lambda t: EPOCH + start if exported(t, start) else None)
            add(
                "kube_job_labels",
                {**labels, "label_velero_io_repo_name": label},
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
            line = label if labelled else repository if len(repository) <= 36 else "unattributed"
            successes.append((line, finish - start))
        if not ok and start > END - WEEK:
            failures += 1

    def observed(t, ok):
        """The durations of the runs in Velero's own metrics: since its last
        restart, and without a run that was under way at a restart."""
        since = max([r for r in velero_restarts if r <= t], default=0)
        return [f - s for s, f, result in runs if (result == "succeeded") == ok and s >= since and f <= t]

    for name, total, ok in (
        ("duration_seconds_sum", sum, True),
        ("duration_seconds_count", len, True),
        ("success_total", len, True),
        ("failure_total", len, False),
    ):
        add(
            f"velero_repo_maintenance_{name}",
            {"repository_name": repository},
            lambda t: total(observed(t, ok)) or None,
        )
    return series, successes, {repository: failures}


def panel_lines(successes, failures):
    """What each panel shows for the runs it counts: its lines by their legend."""
    durations = {}
    # A repository whose label is a hash has no 0: the panel would show it beside the
    # successes under the hash.
    no_success = {repository: 0 for repository in failures if len(repository) <= 63}
    for line, duration in successes:
        durations.setdefault(line, []).append(duration)
    return {
        "Repository maintenance": {
            "{{repository_name}} success": no_success | {line: len(d) for line, d in durations.items()},
            "{{repository_name}} failure": failures,
        },
        "Repository maintenance duration": {
            "{{repository_name}}": {line: sum(d) / len(d) for line, d in durations.items()},
        },
    }


class RepositoryMaintenance(unittest.TestCase):
    def assert_panels_show(self, tests):
        """Runs the queries of both panels once for each (series, panel_lines) pair."""
        # vmalert-tool refuses a test without a rule group.
        rules = {"groups": [{"name": "panel", "rules": [{"record": "panel", "expr": "vector(1)"}]}]}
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
                                {"labels": f'{{repository_name="{line}"}}', "value": value}
                                for line, value in panels[title][legend].items()
                            ],
                        }
                        for title in panels
                        for legend, query in panel_queries(title).items()
                    ],
                }
                for series, panels in tests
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

    def test_each_run_of_the_last_7_days_counts_once_by_its_result(self):
        """The panels show the real number of successes and failures and the real
        mean duration of the maintenance runs of the last 7 days, across restarts
        of Velero and kube-state-metrics."""
        cases = enumerate(itertools.product(
            itertools.product(EVENTS, repeat=2), FIRST_COUNTED_FROM, itertools.product(RESULTS, repeat=3)
        ))
        # The chart's own Job in the same namespace is not a maintenance run.
        upgrade = '{namespace="velero",job_name="velero-upgrade-crds",instance="kube-state-metrics-0"}'
        upgraded = EPOCH + END - 3600
        upgrade_series = [
            {"series": f"kube_job_created{upgrade}", "values": f"_x{END // SCRAPE - 2} {upgraded - 4}x1"},
            {"series": f"kube_job_status_completion_time{upgrade}", "values": f"_x{END // SCRAPE - 2} {upgraded}x1"},
            {"series": f"kube_job_labels{upgrade}", "values": f"_x{END // SCRAPE - 2} 1x1"},
        ]
        # vmalert-tool finds nothing when one test holds the series of all cases, so
        # each pair of events is a test of its own.
        tests = []
        for events, group in itertools.groupby(cases, key=lambda numbered: numbered[1][0]):
            series, successes, failures = [*upgrade_series], [], {}
            for case, (_, first, results) in group:
                runs = []
                for i, (duration, result) in enumerate(zip(DURATIONS, results)):
                    counted_from = FIRST_COUNTED_FROM[first] + i * EVERY
                    runs.append({
                        "succeeded": (counted_from - duration, counted_from, result),
                        "failed": (counted_from, counted_from + FAILED_AFTER, result),
                        "not started": (counted_from, counted_from, result),
                    }[result])
                restarts = {"velero": [], "kube-state-metrics": []}
                for event, (start, _, _) in zip(events, runs[1:]):
                    if event != "nothing":
                        pod, when = event.split()
                        # One second after the scrape that sees the run under way.
                        scrape_in_run = (start // SCRAPE + 1) * SCRAPE
                        restarts[pod].append(scrape_in_run + 1 if when == "during" else start - EVERY // 2)
                # Each case is a repository of its own.
                case_series, case_successes, case_failures = scenario(
                    f"app-{case:04}-backblaze-kopia", case, runs, restarts["velero"], restarts["kube-state-metrics"]
                )
                series += case_series
                successes += case_successes
                failures |= case_failures
            tests.append((series, panel_lines(successes, failures)))
        self.assert_panels_show(tests)

    def test_repositories_with_long_names_keep_separate_lines(self):
        """The panels show the successes, failures and mean of each repository whose
        name Velero leaves out of the Job name, and the successes whose label was
        never exported apart from them, at whichever run kube-state-metrics starts
        to export the label."""
        # Repositories whose runs take turns, for twice as many runs as Velero keeps
        # Jobs. All but the last share the Job name prefix "repo". Each has its own
        # number of failed runs, shown as None.
        repositories = {
            "home-assistant-database-backblaze-kopia": (8, None, 9, 14, 8, 12),
            "home-assistant-documents-backblaze-kopia": (17, 13, 21, None, None, 15),
            "home-assistant-photo-library-and-shared-family-albums-backblaze-kopia": (None, 19, None, None, 18, 20),
            "default-backblaze-kopia": (10, 12, 11, 13, 10, 12),
        }
        first = END - 8 * EVERY
        # From before the first run to after the last scrape, so always to never.
        tests = []
        for labelled_from in range(first - EVERY, END + EVERY, EVERY // 2):
            series, successes, failures = [], [], {}
            for case, (repository, durations) in enumerate(repositories.items()):
                finishes = range(first + case * EVERY // len(repositories), END, EVERY)
                runs = [
                    (finish - (duration or FAILED_AFTER), finish, "succeeded" if duration else "failed")
                    for finish, duration in zip(finishes, durations)
                ]
                repository_series, repository_successes, repository_failures = scenario(
                    repository, case, runs, exporter_replaced=[labelled_from], labelled_from=labelled_from
                )
                series += repository_series
                successes += repository_successes
                failures |= repository_failures
            tests.append((series, panel_lines(successes, failures)))
        self.assert_panels_show(tests)


if __name__ == "__main__":
    unittest.main()
