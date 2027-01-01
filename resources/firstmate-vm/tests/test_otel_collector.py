"""Runs the deployed Collector config and the Infinitary spend dashboard's queries against real parts.

The real Collector Contrib release that deploy pins (the binary inside the pinned package, checked
against its pinned checksum) runs with the config deploy renders, feeding a VictoriaMetrics of the
version the cluster runs. Infinitary 0.8.20's usage report is posted to it as OTLP/HTTP JSON, in
the shape tests/fixtures/infinitary_usage.py takes from the app's own source.

The intents are HOO-522's provider-spend part: Grafana shows Infinitary's estimated spend and tokens
by provider, model and token type; only the two spend series reach the store, without the person's
email; each batch is counted at most once; and a lost batch shows in the failed-send count. The
dashboard's own queries run against what the store holds, over 30 days and over one year.

Needs ansible-playbook and docker (skipped without docker). The first run downloads the package, and
pulls the images. Run with `python3 -m unittest discover -s tests` from resources/firstmate-vm.
"""

import base64
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent / "fixtures"))
import docker_platform  # noqa: E402
import infinitary_usage as usage  # noqa: E402
import leftovers  # noqa: E402
from needs_ansible import needs_ansible  # noqa: E402

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
ROOT = APP.parent.parent
DEPLOYMENT = APP / "src" / "deployment"
DASHBOARD = ROOT / "deployments" / "base" / "grafana" / "dashboards" / "infinitary-spend.json"
GRAFANA_RELEASE = ROOT / "deployments" / "base" / "grafana" / "helm-release.yaml"
VMSINGLE = ROOT / "deployments" / "base" / "metrics" / "vmsingle.yaml"
DOCKER = shutil.which("docker")
ANSIBLE = shutil.which("ansible-playbook")
PYTHON_IMAGE = "python:3.13-alpine"
UBUNTU = "ubuntu:24.04"
VARS = {
    name: value.strip().strip('"')
    for name, value in re.findall(r"(?m)^(otelcol_\w+): (.+)$", (DEPLOYMENT / "vars" / "main.yml").read_text())
}
CACHE = pathlib.Path(leftovers.shared_folder()) / "firstmate-vm-tests"
# The deployment pins the amd64 package, the firstmate VM's. A Docker server of another architecture
# runs the same release's package for its own, checked against the .deb.sha256 the release publishes.
OTHER_PACKAGE_SHA256 = {"arm64": "ad0588e2234122f28447cf8c7c536e618f88b06140fbe7b815cefad452a7b598"}
DAY = 86400
_vmsingle = VMSINGLE.read_text()
CLUSTER_STORE = {
    "points": re.search(r'search\.maxPointsSubqueryPerTimeseries: "(\d+)"', _vmsingle).group(1),
    "memory": re.search(r"limits:\n\s+memory: (\d+)Gi", _vmsingle).group(1) + "g",
}
# The panels that read the home exporter's series (HOO-522 exporter-panels). The provider panels' tests read
# 30 days and a year, and a year of one-minute subqueries is past the store's query memory.
EXPORTER_PANELS = {"Exporter confirmed through", "Exporter lag", "Spend by project", "Spend by Control4 driver", "Control4 spend in selected range", "All-time spend by Control4 driver", "All-time unpriced calls by Control4 driver", "Control4 spend, all time", "Control4 unpriced calls, all time", "All-time snapshot age", "Project spend, rolling 24 hours"}
# The panels that read the home exporter's task and pull request totals; the provider tests have no such series.
TASK_PANELS = {"Tasks completed", "Pull requests merged", "Tasks completed per day", "Pull requests merged per day"}

# What the posting container runs: reads {"url", "body"} from standard input, posts it the way
# Infinitary does (JSON, plain http) and prints the status.
POSTER = """
import json, sys, urllib.request, urllib.error
job = json.load(sys.stdin)
request = urllib.request.Request(job["url"], json.dumps(job["body"]).encode(), {"Content-Type": "application/json"})
try:
    print(urllib.request.urlopen(request, timeout=30).status)
except urllib.error.HTTPError as error:
    print(error.code)
"""


def cost_datasource():
    """The cost data source's entry exactly as the Helm release provisions it, pointed at the test store."""
    lines = GRAFANA_RELEASE.read_text().splitlines()
    start = lines.index("          - name: victoriametrics-cost")
    block = [lines[start]]
    for line in lines[start + 1:]:
        if line.startswith("            "):
            block.append(line)
        else:
            break
    return re.sub(r"(?m)^(\s+url: ).*$", r"\1http://vm:8428", "\n".join(line[8:] for line in block))


def docker_usable():
    return bool(DOCKER) and subprocess.run([DOCKER, "info"], capture_output=True, stdin=subprocess.DEVNULL).returncode == 0


def docker(*args, check=True, stdin=None, timeout=300):
    return subprocess.run(
        [DOCKER, *args], check=check, capture_output=True, text=True, input=stdin, timeout=timeout,
        **({} if stdin is not None else {"stdin": subprocess.DEVNULL}),
    )


def collector_binary(into):
    """The otelcol-contrib inside the pinned package, unpacked into `into` from bytes checked against the pin.

    The download is shared between runs, but each stack copies it, checks the copy and unpacks that,
    so a parallel run cannot read it half written or run a binary that did not come from it."""
    package = into / collector_package().name
    shutil.copyfile(collector_package(), package)
    found = hashlib.sha256(package.read_bytes()).hexdigest()
    if found != collector_sha256():
        raise AssertionError(f"the package is {found}, not the pinned {collector_sha256()}")
    # As the test user, so that the unpacked files can be removed without root.
    docker("run", "--rm", "--user", f"{os.getuid()}:{os.getgid()}", "--volume", f"{into}:/work", UBUNTU, "dpkg-deb", "-x", f"/work/{package.name}", "/work/unpacked")
    return into / "unpacked" / "usr" / "bin" / "otelcol-contrib"


def collector_sha256():
    arch = docker_platform.arch()
    return VARS["otelcol_deb_sha256"] if arch == "amd64" else OTHER_PACKAGE_SHA256[arch]


def collector_package():
    """The pinned release's package for the Docker server's architecture, downloaded once into the shared cache.

    Whoever reads it checks it against collector_sha256()."""
    CACHE.mkdir(exist_ok=True)
    arch = docker_platform.arch()
    shared = CACHE / f"otelcol-contrib_{VARS['otelcol_version']}_linux_{arch}.deb"
    if not shared.exists():
        url = VARS["otelcol_deb_url"].replace("{{ otelcol_version }}", VARS["otelcol_version"]).replace("_linux_amd64.deb", f"_linux_{arch}.deb")
        with urllib.request.urlopen(url, timeout=300) as answer:
            partial = pathlib.Path(tempfile.mkdtemp()) / shared.name
            partial.write_bytes(answer.read())
        os.replace(partial, shared)
    return shared


def render_config(into, **overrides):
    """The Collector's configuration as deploy writes it, from the real template and vars file."""
    values = {
        "admin_username": "dev",
        "observability_host": "vm",
        "observability_port": 8428,
        # A minute between two pushes of the Collector's own counters would only slow the tests down.
        "otelcol_self_interval_ms": 1000,
        **overrides,
    }
    play = into / "render.yml"
    play.write_text(
        "- hosts: localhost\n  gather_facts: false\n  vars_files: [%s]\n  tasks:\n"
        "    - ansible.builtin.template: {src: %s, dest: %s}\n"
        % (DEPLOYMENT / "vars" / "main.yml", DEPLOYMENT / "templates" / VARS["otelcol_config_source"], into / "config.yaml")
    )
    done = subprocess.run(
        [ANSIBLE, "--inventory", "localhost,", "--extra-vars", json.dumps(values), "--connection", "local", str(play)],
        capture_output=True, text=True, stdin=subprocess.DEVNULL,
        env={"PATH": os.environ["PATH"], "TMPDIR": str(into), "ANSIBLE_HOME": str(into / "ansible-home"), "ANSIBLE_LOCAL_TEMP": str(into / "ansible-tmp")},
    )
    if done.returncode != 0:
        raise AssertionError(done.stdout + done.stderr)
    return into / "config.yaml"


class Stack:
    """A VictoriaMetrics and a Collector on one throwaway network, torn down by close()."""

    def __init__(self, collector=True, cluster_store=False, **config):
        """collector=False leaves the Collector out, for tests that write the store directly. cluster_store=True runs
        the store as deployments/base/metrics/vmsingle.yaml does: its query cache on, its subquery point limit and its memory limit."""
        self.collector, self.cluster_store = collector, cluster_store
        self.tag = uuid.uuid4().hex[:10]
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix="otelcol-test-"))
        self.network, self.vm_name, self.collector_name = (f"otel-{kind}-{self.tag}" for kind in ("net", "vm", "col"))
        try:
            self.start(config)
        except BaseException:
            # The caller never gets the stack to close, so what a failed setup made goes here.
            self.close()
            raise

    def start(self, config):
        docker("network", "create", self.network)
        docker(
            "run", "--detach", "--name", self.vm_name, "--network", self.network, "--network-alias", "vm",
            "--publish", "127.0.0.1::8428", *self.store_limits(), "victoriametrics/victoria-metrics:v1.156.0",
            "-retentionPeriod=2y",
            # The store hides the last 30 seconds from every query by default, so a test could not read what it just sent.
            "-search.latencyOffset=0s",
            # A query that ran before every batch was in would otherwise keep its partial answer.
            *([] if self.cluster_store else ["-search.disableCache"]),
            *(["-search.maxPointsSubqueryPerTimeseries=" + CLUSTER_STORE["points"]] if self.cluster_store else []),
        )
        self.find_store()
        if self.collector:
            self.binary = collector_binary(self.dir)
            self.config = render_config(self.dir, **config)
            self.start_collector()
        self.wait_for(lambda: self.get("/health") == "OK", "VictoriaMetrics to answer")

    def store_limits(self):
        return ["--memory", CLUSTER_STORE["memory"]] if self.cluster_store else []

    def find_store(self):
        port = docker("port", self.vm_name, "8428/tcp").stdout.split()[0].rsplit(":", 1)[1]
        self.query_url = f"http://127.0.0.1:{port}"

    def stop_store(self):
        docker("stop", self.vm_name)

    def start_store(self):
        """Docker publishes the store's port on another host port after a restart."""
        docker("start", self.vm_name)
        self.find_store()
        self.wait_for(lambda: self.get("/health") == "OK", "the store to be back")

    def start_collector(self):
        docker(
            "run", "--detach", "--name", self.collector_name, "--network", self.network,
            "--volume", f"{self.binary}:/otelcol-contrib:ro", "--volume", f"{self.config}:/config.yaml:ro",
            PYTHON_IMAGE, "/otelcol-contrib", "--config=/config.yaml",
        )
        self.wait_for(
            lambda: "Everything is ready" in docker("logs", self.collector_name).stderr + docker("logs", self.collector_name).stdout,
            "the Collector to start",
        )

    def start_grafana(self):
        """A Grafana of the version the cluster's chart installs, provisioned the way the cluster provisions it:
        the dashboard file from deployments/base/grafana/dashboards and the store as its default Prometheus datasource."""
        self.grafana_name = f"otel-graf-{self.tag}"
        (self.dir / "datasources.yaml").write_text(
            "apiVersion: 1\ndatasources:\n  - name: victoriametrics\n    uid: vm\n    type: prometheus\n    orgId: 1\n"
            "    url: http://vm:8428\n    access: proxy\n    isDefault: true\n" + cost_datasource() + "\n"
        )
        (self.dir / "dashboards.yaml").write_text(
            "apiVersion: 1\nproviders:\n  - name: custom\n    type: file\n    options: {path: /dashboards}\n"
        )
        docker(
            "run", "--detach", "--name", self.grafana_name, "--network", self.network, "--publish", "127.0.0.1::3000",
            "--env", "GF_SECURITY_ADMIN_PASSWORD=admin",
            # Grafana otherwise downloads newer copies of its bundled plugins after it starts, and a plugin is
            # unregistered while its copy is replaced: a query then answers 404 plugin.notRegistered.
            "--env", "GF_PLUGINS_PREINSTALL_DISABLED=true",
            "--volume", f"{self.dir / 'datasources.yaml'}:/etc/grafana/provisioning/datasources/datasources.yaml:ro",
            "--volume", f"{self.dir / 'dashboards.yaml'}:/etc/grafana/provisioning/dashboards/dashboards.yaml:ro",
            "--volume", f"{DASHBOARD.parent}:/dashboards:ro",
            "grafana/grafana:13.3.1",
        )
        port = docker("port", self.grafana_name, "3000/tcp").stdout.split()[0].rsplit(":", 1)[1]
        self.grafana_url = f"http://127.0.0.1:{port}"
        self.wait_for(lambda: self.grafana("/api/health").get("database") == "ok", "Grafana to answer", seconds=120)

    def grafana(self, path, body=None):
        request = urllib.request.Request(
            self.grafana_url + path, json.dumps(body).encode() if body is not None else None,
            {"Content-Type": "application/json", "Authorization": "Basic " + base64.b64encode(b"admin:admin").decode()},
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as answer:
                return json.loads(answer.read())
        except urllib.error.HTTPError as error:
            raise AssertionError(f"Grafana answered {error.code} to {path}: {error.read().decode()[:1500]}") from None

    def close(self):
        for name in (self.collector_name if self.collector else None, self.vm_name, getattr(self, "grafana_name", None)):
            if name is None:
                continue
            docker("rm", "--force", name, check=False)
        docker("network", "rm", self.network, check=False)
        shutil.rmtree(self.dir)

    def wait_for(self, condition, what, seconds=60):
        deadline = time.time() + seconds
        while time.time() < deadline:
            try:
                if condition():
                    return
            except OSError:
                pass
            time.sleep(0.5)
        logs = docker("logs", self.collector_name, check=False).stderr[-3000:] if self.collector else ""
        raise AssertionError(f"timed out waiting for {what}\n{logs}")

    def get(self, path, **params):
        url = self.query_url + path + ("?" + urllib.parse.urlencode(params) if params else "")
        with urllib.request.urlopen(url, timeout=30) as answer:
            body = answer.read().decode()
        return body if path == "/health" else json.loads(body)

    def flush(self):
        """Makes everything written so far searchable, and drops the store's cached answers of no series."""
        with urllib.request.urlopen(self.query_url + "/internal/force_flush", timeout=30) as answer:
            answer.read()

    def post(self, signal, body):
        """What Infinitary does: one OTLP/HTTP JSON body to the loopback address, from inside the same host."""
        url = f"http://127.0.0.1:{VARS['otelcol_receiver_port']}/v1/{signal}"
        done = docker("exec", "--interactive", self.collector_name, "python", "-c", POSTER, stdin=json.dumps({"url": url, "body": body}))
        return int(done.stdout.strip())

    def send(self, calls, at, **options):
        """One batch: its metrics and then its spans. Returns the metrics' status."""
        bodies = usage.body(calls, at, extra_metric=True, resource_email=True, **options)
        status = self.post("metrics", bodies["metrics"])
        self.post("traces", bodies["traces"])
        return status

    def query(self, expr, at=None):
        """An instant query's series, as {label set: value}."""
        answer = self.get("/api/v1/query", query=expr, time=str(at if at is not None else time.time()))
        return {
            tuple(sorted((k, v) for k, v in series["metric"].items() if k != "__name__")): float(series["value"][1])
            for series in answer["data"]["result"]
        }

    @staticmethod
    def window():
        """The whole span the tests send into, as explicit bounds: the store reads start=0 as no start and lists only the last few minutes."""
        now = int(time.time())
        return {"start": str(now - 400 * DAY), "end": str(now + 60)}

    def import_samples(self, samples, name="infinitary_attributed_cost_usd"):
        """Writes exporter samples, each (labels, value, unix seconds), into the store as the exporter's remote write would."""
        lines = "".join(
            "%s{%s} %s %d\n" % (name, ",".join(f'{k}="{v}"' for k, v in labels.items()), value, at * 1000)
            for labels, value, at in samples
        )
        request = urllib.request.Request(self.query_url + "/api/v1/import/prometheus", lines.encode(), method="POST")
        with urllib.request.urlopen(request, timeout=30) as answer:
            assert answer.status == 204

    def import_gauge(self, name, value, at):
        request = urllib.request.Request(self.query_url + "/api/v1/import/prometheus", f"{name} {value} {at * 1000}\n".encode(), method="POST")
        with urllib.request.urlopen(request, timeout=30) as answer:
            assert answer.status == 204

    def series_names(self):
        return set(self.get("/api/v1/label/__name__/values", **self.window())["data"])


def call(provider, model, role, usd, input=0, output=0, cache_read=0, cache_creation=0, **options):
    return usage.call(provider, model, role, usd, input, output, cache_read, cache_creation, **options)


@needs_ansible
@unittest.skipUnless(docker_usable(), "docker is not available")
class SpendPipelineTests(unittest.TestCase):
    """HOO-522 provider-spend: the spend series reach the store by provider, model and token type, and nothing else does."""

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack()
        cls.addClassCleanup(cls.stack.close)
        cls.now = int(time.time())
        # Three batches: long ago (only a one-year range sees it), 20 days ago and three hours ago.
        # Each model has its own numbers, and each token type its own, so a mixed-up label changes a sum.
        cls.batches = [
            (cls.now - 200 * DAY, [
                call("anthropic", "claude-opus-4-7", "firstmate", 1.25, 1000, 200, 50000, 3000, work_kind="plan"),
                call("openai", "gpt-5", "crewmate", 0.5, 2000, 300, 7, 11, work_kind="implement", served=True),
            ]),
            (cls.now - 20 * DAY, [
                call("anthropic", "claude-opus-4-7", "crewmate", 2.0, 500, 100, 10000, 0, work_kind="review"),
                call("anthropic", "claude-sonnet-4-6", "firstmate", 0.1, 40, 9, 1300, 17, work_kind="research"),
                # The same label set in one batch is one point: the report sums it.
                call("anthropic", "claude-sonnet-4-6", "firstmate", 0.2, 60, 11, 700, 3, work_kind="research"),
            ]),
            (cls.now - 3 * 3600, [
                call("openai", "gpt-5", "firstmate", 0.75, 800, 90, 4, 5, work_kind="operation", served=True),
                # Larger than the same series' point 200 days ago in every value: a query that takes the
                # difference of a series' points, as increase does, would not add the two.
                call("anthropic", "claude-opus-4-7", "firstmate", 2.5, 1100, 250, 60000, 4000, work_kind="plan"),
                # A ledger row with no work kind reports none.
                call("anthropic", "claude-haiku-4-5", "crewmate", 0.05, 12, 3, 0, 0),
            ]),
        ]
        for at, calls in cls.batches:
            assert cls.stack.send(calls, at) == 200
        every_call = [c for _, calls in cls.batches for c in calls]
        spend = sum(c["usd"] for c in every_call)
        tokens = sum(sum(c["tokens"].values()) for c in every_call)

        def everything_readable():
            """Data older than the newest partition becomes searchable a little later than recent data."""
            cost = cls.stack.query('sum(sum_over_time({"infinitary.cost.usage"}[400d]))')
            counted = cls.stack.query('sum(sum_over_time({"gen_ai.client.token.usage_sum"}[400d]))')
            # The name and label listings read the index, which lags the samples; the tests that look for
            # something absent there need it to hold what is present first.
            listed = cls.stack.series_names() >= {"infinitary.cost.usage", "gen_ai.client.token.usage_sum", "gen_ai.client.token.usage_count", "gen_ai.client.token.usage_bucket"}
            return (
                len(cost) == len(counted) == 1
                and abs(list(cost.values())[0] - spend) < 1e-9
                and list(counted.values())[0] == tokens
                and listed
                and {"infinitary.role", "gen_ai.token.type"} <= set(cls.stack.get("/api/v1/labels", **cls.stack.window())["data"])
            )

        cls.stack.wait_for(everything_readable, "the batches to be readable")

    def calls_within(self, days):
        return [c for at, calls in self.batches if at >= self.now - days * DAY for c in calls]

    @staticmethod
    def label_set(c, token_type=None):
        """What a series of this call carries in the store, as (name, value) pairs; absent labels are left out."""
        labels = {
            "gen_ai.provider.name": c["provider"],
            "gen_ai.response.model" if c["served"] else "gen_ai.request.model": c["model"],
            "infinitary.role": c["role"],
            "infinitary.work_kind": c["work_kind"],
            "gen_ai.token.type": token_type,
        }
        return tuple(sorted((k, v) for k, v in labels.items() if v is not None))

    def stored(self, selector):
        """The label sets of the series a selector finds, without the labels Infinitary and the store add."""
        ignored = {"gen_ai.operation.name", "scope.name", "scope.version", "service.name"}
        return {tuple(item for item in k if item[0] not in ignored) for k in self.stack.query(f"count_over_time({selector}[400d])")}

    def test_the_spend_series_arrive_with_provider_model_role_work_kind_and_token_type(self):
        every_call = [c for _, calls in self.batches for c in calls]
        self.assertEqual(self.stored('{"infinitary.cost.usage"}'), {self.label_set(c) for c in every_call})
        self.assertEqual(
            self.stored('{"gen_ai.client.token.usage_sum"}'),
            {self.label_set(c, kind) for c in every_call for kind in ("input", "output", "cache_read", "cache_creation")},
        )

    def test_only_the_two_spend_series_and_the_collectors_own_counters_reach_the_store(self):
        names = {n for n in self.stack.series_names() if not n.startswith("otelcol_")}
        self.assertEqual(
            names,
            {
                "infinitary.cost.usage",
                "gen_ai.client.token.usage_sum",
                "gen_ai.client.token.usage_count",
                "gen_ai.client.token.usage_bucket",
            },
        )

    def test_the_email_reaches_no_series_and_no_label(self):
        labels = self.stack.get("/api/v1/labels", **self.stack.window())["data"]
        self.assertNotIn("user.email", labels)
        for label in labels:
            values = self.stack.get(f"/api/v1/label/{urllib.parse.quote(label, safe='')}/values", **self.stack.window())["data"]
            self.assertNotIn(usage.EMAIL, values, label)

    def test_the_collector_listens_on_the_loopback_address_only(self):
        address = docker(
            "inspect", "--format", "{{(index .NetworkSettings.Networks \"%s\").IPAddress}}" % self.stack.network, self.stack.collector_name
        ).stdout.strip()
        refused = docker(
            "run", "--rm", "--network", self.stack.network, PYTHON_IMAGE, "python", "-c",
            f"import socket,sys\ntry:\n socket.create_connection(('{address}', {VARS['otelcol_receiver_port']}), timeout=5)\nexcept OSError:\n sys.exit(0)\nsys.exit(1)",
            check=False,
        )
        self.assertEqual(refused.returncode, 0, "another container reached the Collector's receiver")

    def test_traces_and_logs_are_accepted_so_infinitary_sees_no_failed_send(self):
        bodies = usage.body([call("openai", "gpt-5", "firstmate", 0.01, 1, 1, 0, 0)], self.now)
        self.assertEqual(self.stack.post("traces", bodies["traces"]), 200)
        self.assertEqual(self.stack.post("logs", {"resourceLogs": []}), 200)

    def test_a_report_of_only_other_metrics_is_accepted_and_stores_nothing(self):
        at = self.now - 600
        bodies = usage.body([call("openai", "gpt-5", "firstmate", 0.01, 1, 1, 0, 0)], at, only_unrelated=True)
        self.assertEqual([m["name"] for m in bodies["metrics"]["resourceMetrics"][0]["scopeMetrics"][0]["metrics"]], ["infinitary.heartbeat"])
        self.assertEqual(self.stack.post("metrics", bodies["metrics"]), 200)
        time.sleep(3)
        self.assertNotIn("infinitary.heartbeat", self.stack.series_names())
        self.assertEqual(self.stack.query('count_over_time({"infinitary.heartbeat"}[400d])'), {})

    def panels(self):
        panels = [p for p in json.loads(DASHBOARD.read_text())["panels"] if p["type"] != "row"]
        titles = [p["title"] for p in panels]
        self.assertEqual(len(titles), len(set(titles)), "two panels share a title, so a test could read the wrong one")
        return {p["title"]: p for p in panels}

    def run_panel(self, title, days, at=None):
        """The panel's query with Grafana's range and interval filled in, as {legend: value}."""
        (target,) = self.panels()[title]["targets"]
        expr = target["expr"].replace("$__range", f"{days}d").replace("$__interval", "5m")
        legend = target["legendFormat"]
        out = {}
        for labels, value in self.stack.query(expr, at).items():
            labels = dict(labels)
            out[re.sub(r"{{\s*([^}]+?)\s*}}", lambda m: labels[m.group(1)], legend)] = value
        return out

    def approx(self, found, wanted):
        self.assertEqual(set(found), set(wanted), found)
        for key, value in wanted.items():
            self.assertAlmostEqual(found[key], value, places=6, msg=f"{key}: {found}")

    def sums(self, calls, label):
        out = {}
        for c in calls:
            out[label(c)] = out.get(label(c), 0) + c["usd"]
        return out

    def test_the_spend_by_provider_model_and_role_adds_up_over_30_days_and_over_a_year(self):
        for days in (30, 365):
            calls = self.calls_within(days)
            with self.subTest(days=days):
                self.approx(self.run_panel("Spend by provider", days), self.sums(calls, lambda c: c["provider"]))
                self.approx(self.run_panel("Spend by model", days), self.sums(calls, lambda c: c["model"]))
                self.approx(self.run_panel("First mate and crewmates", days), self.sums(calls, lambda c: c["role"]))
                self.approx(self.run_panel("Estimated spend", days), {"": sum(c["usd"] for c in calls)})

    def test_the_model_column_holds_the_requested_and_the_served_model_together(self):
        models = set(self.run_panel("Spend by model", 365))
        self.assertEqual(models, {"claude-opus-4-7", "claude-sonnet-4-6", "claude-haiku-4-5", "gpt-5"})

    def test_tokens_keep_input_output_cache_read_and_cache_creation_apart(self):
        for days in (30, 365):
            calls = self.calls_within(days)
            with self.subTest(days=days):
                wanted = {kind: sum(c["tokens"][kind] for c in calls) for kind in ("input", "output", "cache_read", "cache_creation")}
                self.approx(self.run_panel("Tokens by type", days), wanted)
                self.approx(self.run_panel("Token sum", days), {"": sum(wanted.values())})
                by_provider = {}
                for c in calls:
                    by_provider[c["provider"]] = by_provider.get(c["provider"], 0) + sum(c["tokens"].values())
                self.approx(self.run_panel("Token sum by provider", days), by_provider)

    def test_the_last_24_hours_hold_only_the_newest_batch(self):
        newest = self.batches[-1][1]
        self.approx(self.run_panel("Spend, last 24 h", 30), {"": sum(c["usd"] for c in newest)})

    def test_the_rolling_24_hours_follow_a_batch_in_and_out_of_the_window(self):
        at, calls = self.batches[1]
        total = sum(c["usd"] for c in calls)
        inside = self.run_panel("Spend, rolling 24 hours", 30, at=at + 3600)
        self.approx(inside, self.sums(calls, lambda c: c["provider"]))
        self.assertEqual(sum(inside.values()), total)
        self.assertEqual(self.run_panel("Spend, rolling 24 hours", 30, at=at + 25 * 3600), {})
        tokens = self.run_panel("Tokens, rolling 24 hours", 30, at=at + 3600)
        self.approx(tokens, {kind: sum(c["tokens"][kind] for c in calls) for kind in ("input", "output", "cache_read", "cache_creation")})

    def range_last(self, title, days):
        """The panel's query as Grafana asks a time series for `days`: about 1000 points. Returns {legend: value at the range's end}."""
        (target,) = self.panels()[title]["targets"]
        step = days * DAY // 1000
        expr = target["expr"].replace("$__interval", f"{step}s").replace("$__range", f"{days}d")
        answer = self.stack.get("/api/v1/query_range", query=expr, start=str(self.now - 1000 * step), end=str(self.now), step=str(step))
        self.assertEqual(answer["status"], "success")
        out = {}
        for series in answer["data"]["result"]:
            out[re.sub(r"{{\s*([^}]+?)\s*}}", lambda m: series["metric"][m.group(1)], target["legendFormat"])] = float(series["values"][-1][1])
        return out

    def test_every_time_series_reads_at_30_days_and_a_year_and_ends_on_the_newest_24_hours(self):
        newest = self.batches[-1][1]
        by_provider = self.sums(newest, lambda c: c["provider"])
        by_type = {kind: sum(c["tokens"][kind] for c in newest) for kind in ("input", "output", "cache_read", "cache_creation")}
        for days in (30, 365):
            with self.subTest(days=days):
                self.approx(self.range_last("Spend, rolling 24 hours", days), by_provider)
                self.approx(self.range_last("Tokens, rolling 24 hours", days), by_type)

    def test_every_panel_answers_over_30_days_and_a_year_and_none_of_the_two_failure_panels_has_a_failure_to_show(self):
        failure = {"Failed points", "Failed points over time"}
        self.assertTrue(failure <= set(self.panels()))
        for title, panel in self.panels().items():
            if panel["type"] == "text" or title in EXPORTER_PANELS | TASK_PANELS:
                continue
            for days in (30, 365):
                (target,) = panel["targets"]
                expr = target["expr"].replace("$__range", f"{days}d").replace("$__interval", "5m")
                with self.subTest(panel=title, days=days):
                    found = self.stack.query(expr)
                    if title in failure:
                        self.assertEqual(found, {}, "nothing was lost, so the failed points are empty")
                    else:
                        self.assertNotEqual(found, {})


@needs_ansible
@unittest.skipUnless(docker_usable(), "docker is not available")
class AtMostOnceTests(unittest.TestCase):
    """HOO-522 provider-spend: a usage report reaches the shared store at most once, and the points of a lost one are counted.

    The rule holds across a store that refuses a report and comes back, with the Collector left
    running and with it restarted, so neither a retry in memory nor one that survives a restart
    can bring the lost report back. Each test has its own stack, so the failed-point counts start at zero."""

    def setUp(self):
        self.stack = Stack()
        self.addCleanup(self.stack.close)

    def panels(self):
        return {p["title"]: p for p in json.loads(DASHBOARD.read_text())["panels"] if p["type"] != "row"}

    def lose_one_report_and_send_another(self, restart):
        stack = self.stack
        now = int(time.time())
        lost = [call("anthropic", "claude-lost", "firstmate", 3.0, 100, 20, 5000, 300)]
        # Infinitary's own batch, to be sure the store is reachable before it goes down.
        self.assertEqual(stack.send([call("openai", "gpt-5", "crewmate", 0.5, 10, 2, 0, 0, served=True)], now - 1800), 200)
        stack.stop_store()
        status = stack.send(lost, now - 60)
        self.assertNotEqual(status, 200, "Infinitary must see the refusal, since it never retries")
        stack.start_store()
        if restart:
            docker("restart", stack.collector_name)
            # Logs since this start only: the first start's "ready" line is younger than a fixed window on a
            # fast machine, and the Collector would not yet listen.
            started = docker("inspect", "--format", "{{.State.StartedAt}}", stack.collector_name).stdout.strip()
            stack.wait_for(lambda: "Everything is ready" in docker("logs", stack.collector_name, "--since", started).stderr, "the Collector to restart")
        later = [call("openai", "gpt-5", "firstmate", 0.25, 1, 1, 1, 1, served=True)]
        self.assertEqual(stack.send(later, now - 30), 200)
        stack.wait_for(lambda: stack.query('count_over_time({"infinitary.cost.usage", "infinitary.role"="firstmate"}[1h])') != {}, "the later batch")
        # Longer than the exporter's default retry interval, so a retry left on would have come by now.
        time.sleep(12)
        return now

    def assert_lost_report_never_arrived(self, now):
        spend = self.stack.query('sum(sum_over_time({"infinitary.cost.usage"}[1h]))', now)
        self.assertEqual(list(spend.values()), [0.75], "the lost report came back, or the later one was counted twice")
        self.assertEqual(self.stack.query('count_over_time({"gen_ai.request.model"="claude-lost"}[1h])', now), {})

    def test_a_report_refused_while_the_store_is_down_never_arrives_later_with_the_collector_still_running(self):
        self.assert_lost_report_never_arrived(self.lose_one_report_and_send_another(restart=False))

    def test_a_report_refused_while_the_store_is_down_never_arrives_later_after_a_collector_restart(self):
        self.assert_lost_report_never_arrived(self.lose_one_report_and_send_another(restart=True))

    def test_both_failure_panels_count_the_lost_points_once_the_store_is_back(self):
        stack = self.stack
        stack.stop_store()
        stack.send([call("anthropic", "claude-lost", "firstmate", 3.0, 100, 20, 5000, 300)], int(time.time()) - 5)
        stack.start_store()
        stat = self.panels()["Failed points"]["targets"][0]["expr"].replace("$__range", "1h")
        trend = self.panels()["Failed points over time"]["targets"][0]["expr"].replace("$__interval", "5m")
        # One cost point and four token points (one per token type) of the lost report.
        stack.wait_for(lambda: list(stack.query(stat).values()) == [5.0], "the failed-point count to arrive")
        answer = stack.get("/api/v1/query_range", query=trend, start=str(int(time.time()) - 3600), end=str(int(time.time())), step="300")
        (series,) = answer["data"]["result"]
        self.assertEqual(sum(float(v) for _, v in series["values"]), 5.0)


# The tag names the platform, so that an image of the other architecture under the same tag is never reused.
GUEST_IMAGE = "firstmate-vm-tests-ansible:ubuntu-24.04-{arch}"


@unittest.skipUnless(docker_usable(), "docker is needed")
class PackageInstallInGuestTests(unittest.TestCase):
    """HOO-522 provider-spend: deploy's task file installs the real pinned package in a disposable Ubuntu guest.

    The task tests in test_deploy.py that run apt and dpkg for real are skipped on a developer's machine;
    this starts the container they run in. The guest has no systemd, so the service's own start is a
    stand-in; the pinned package, its conffile handling and its binary are the real ones."""

    def test_the_pinned_package_installs_over_the_config_and_a_newer_one_that_rejects_it_is_stopped(self):
        # dpkg refuses a package of another architecture, so the guest has the package's: amd64 on CI, as on the VM.
        arch = docker_platform.arch()
        image = GUEST_IMAGE.format(arch=arch)
        if docker("image", "inspect", image, check=False).returncode != 0:
            docker(
                "build", "--platform", f"linux/{arch}", "--label", leftovers.KEPT, "--tag", image, "-",
                timeout=900,
                stdin=f"FROM {UBUNTU}\nRUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "
                "ansible-core python3-apt ca-certificates && rm -rf /var/lib/apt/lists/*\n",
            )
        with tempfile.TemporaryDirectory(prefix="otelcol-guest-") as folder:
            package = pathlib.Path(folder) / collector_package().name
            shutil.copyfile(collector_package(), package)
            done = docker(
                "run", "--rm", "--platform", f"linux/{arch}", "--volume", f"{ROOT}:/repo:ro", "--volume", f"{folder}:/pkg:ro",
                "--env", "FIRSTMATE_TEST_GUEST=1", "--env", "PYTHONDONTWRITEBYTECODE=1", "--env", f"FIRSTMATE_TEST_DEB=file:///pkg/{package.name}",
                "--env", f"FIRSTMATE_TEST_DEB_SHA256={collector_sha256()}",
                "--workdir", "/repo/resources/firstmate-vm/tests", image,
                "python3", "-m", "unittest", "test_deploy.OtelCollectorPackageGuestTests", "-v",
                check=False, timeout=900,
            )
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertNotIn("skipped", done.stderr.split("Ran ")[-1], done.stderr)


@needs_ansible
@unittest.skipUnless(docker_usable(), "docker is not available")
class ProvisionedDashboardTests(unittest.TestCase):
    """HOO-522 provider-spend: the dashboard file the cluster provisions answers every target at 30 days and one year.

    A Grafana of the cluster chart's version loads deployments/base/grafana/dashboards as the cluster does,
    and each panel's target is sent to it through its query API against the store the Collector fed."""

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack()
        cls.addClassCleanup(cls.stack.close)
        cls.now = int(time.time())
        cls.kept = [
            call("anthropic", "claude-opus-4-7", "firstmate", 1.25, 1000, 200, 50000, 3000, work_kind="plan"),
            call("openai", "gpt-5", "crewmate", 0.5, 2000, 300, 7, 11, work_kind="implement", served=True),
        ]
        assert cls.stack.send(cls.kept, cls.now - 600) == 200
        # A report the store refuses: one cost point and four token points are lost and counted.
        cls.stack.stop_store()
        cls.stack.send([call("anthropic", "claude-lost", "firstmate", 3.0, 1, 1, 1, 1)], cls.now - 5)
        cls.stack.start_store()
        cls.stack.start_grafana()
        cls.stack.wait_for(lambda: cls.stack.query('sum(increase_pure(otelcol_exporter_send_failed_metric_points{exporter="otlp_http/victoriametrics"}[1h]))') != {}, "the failed-point count")

    def provisioned(self):
        found = self.stack.grafana("/api/dashboards/uid/infinitary-spend")
        return found["dashboard"]

    def run_target(self, target, days):
        expr = target["expr"]
        step = max(days * DAY // 1000, 15)
        query = {
            "refId": target["refId"], "datasource": {"type": "prometheus", "uid": "vm"}, "expr": expr,
            "instant": bool(target.get("instant")), "range": bool(target.get("range", not target.get("instant"))),
            "intervalMs": step * 1000, "maxDataPoints": 1000, "legendFormat": target.get("legendFormat", ""),
        }
        # Grafana aligns a time series' steps to the clock, so over a year (steps of 6 hours) the last
        # step can come before a report from minutes ago. Ending one step later reads what the next step will show.
        end = "now" if target.get("instant") else f"now+{step}s"
        answer = self.stack.grafana("/api/ds/query", {"queries": [query], "from": f"now-{days}d", "to": end})
        frames = answer["results"][target["refId"]].get("frames", [])
        return [[v for v in frame["data"]["values"][-1] if v is not None] for frame in frames]

    def test_the_cluster_provisions_the_dashboard_and_every_target_answers_over_30_days_and_a_year(self):
        dashboard = self.provisioned()
        self.assertEqual(dashboard["title"], "Infinitary spend")
        panels = [p for p in dashboard["panels"] if p["type"] != "row"]
        failure = {"Failed points", "Failed points over time"}
        spend = sum(c["usd"] for c in self.kept)
        for panel in panels:
            if panel["type"] == "text" or panel["title"] in EXPORTER_PANELS | TASK_PANELS:
                continue
            for days in (30, 365):
                (target,) = panel["targets"]
                with self.subTest(panel=panel["title"], days=days):
                    series = self.run_target(target, days)
                    self.assertNotEqual(series, [], "the target returned nothing")
                    if panel["title"] == "Estimated spend":
                        self.assertAlmostEqual(sum(sum(s) for s in series), spend, places=6)
                    if panel["title"] == "Failed points":
                        self.assertEqual(sum(sum(s) for s in series), 5.0)
                    if panel["title"] == "Failed points over time":
                        self.assertEqual(sum(sum(s) for s in series), 5.0)
        self.assertTrue(failure <= {p["title"] for p in panels})
        self.assertTrue(EXPORTER_PANELS <= {p["title"] for p in panels})

    def test_the_failure_trend_has_markers_on_and_its_30_day_target_returns_the_failure_as_its_only_nonzero_sample(self):
        # A line needs two samples; with markers hidden a single sample between gaps is drawn as nothing, though the legend still reads it.
        # This checks the setting and the query's samples. The drawn mark is observed in the browser scenario.
        panel = next(p for p in self.provisioned()["panels"] if p["title"] == "Failed points over time")
        self.assertIn(panel["fieldConfig"]["defaults"]["custom"]["showPoints"], ("auto", "always"))
        (series,) = self.run_target(panel["targets"][0], 30)
        # Once the counter exists a later step reads 0, so the range may end with a 0 after the 5 or, before the step closes, with the 5 alone.
        self.assertEqual([v for v in series if v != 0], [5.0])


class DashboardWiringTests(unittest.TestCase):
    """HOO-522 provider-spend: Grafana's Helm release mounts a ConfigMap, and the dashboard file is in that one."""

    def test_the_dashboard_is_a_file_of_the_configmap_the_helm_release_mounts(self):
        grafana = DASHBOARD.parent.parent
        mounted = re.search(r"(?m)^\s+dashboardsConfigMaps:\n\s+\w+: (\S+)$", (grafana / "helm-release.yaml").read_text()).group(1)
        generators = re.split(r"(?m)^  - name: ", (grafana / "kustomization.yaml").read_text().split("configMapGenerator:")[1])[1:]
        files = {
            block.splitlines()[0]: re.findall(r"(?m)^      - (\S+)$", block.split("generatorOptions:")[0])
            for block in generators
        }
        self.assertIn(f"dashboards/{DASHBOARD.name}", files[mounted])


class GrafanaPanelReads:
    """Sends a dashboard panel's saved target through Grafana's query API. Needs self.stack with Grafana started and self.END."""

    @staticmethod
    def resolved(datasource):
        """The dashboard's source picker is a browser-side variable; the store's provisioned uid stands in for what it selects."""
        return dict(datasource, uid="vm") if datasource["uid"] == "${datasource}" else datasource

    def panel(self, title):
        dashboard = self.stack.grafana("/api/dashboards/uid/infinitary-spend")["dashboard"]
        (panel,) = [p for p in dashboard["panels"] if p["title"] == title]
        return panel

    def frames(self, title, start=None, end=None, expr=None, max_points=None, now=None, ref="A"):
        """The saved target sent as Grafana sends it for a range, as {legend: [(unix second, value)]}.
        The browser fills $__from and $__to (milliseconds) into the query text; the query API does not, so this does.
        `now` stands in for the store's now() in the query text, so a range can be read as it was the minutes after a midnight."""
        panel = self.panel(title)
        (target,) = [t for t in panel["targets"] if t["refId"] == ref]
        start, end = start or self.END - 7 * DAY, end or self.END
        instant = bool(target.get("instant"))
        max_points = max_points or panel.get("maxDataPoints", 1000)
        query = {
            "refId": target["refId"], "datasource": self.resolved(target["datasource"]), "expr": (expr or target["expr"]).replace("$__from", str(start * 1000)).replace("$__to", str(end * 1000)).replace("now()", str(now) if now else "now()"),
            "instant": instant, "range": bool(target.get("range", not instant)),
            "intervalMs": max((end - start) * 1000 // max_points, 1000), "maxDataPoints": max_points,
            "legendFormat": target.get("legendFormat", ""),
            **({"interval": target["interval"]} if "interval" in target else {}),
        }
        answer = self.stack.grafana("/api/ds/query", {"queries": [query], "from": str(start * 1000), "to": str(end * 1000)})
        out = {}
        for frame in answer["results"][target["refId"]].get("frames", []):
            if len(frame["schema"]["fields"]) < 2:
                continue
            name = frame["schema"]["fields"][1]["config"].get("displayNameFromDS", "")
            times, values = frame["data"]["values"]
            out[name] = [(t // 1000, v) for t, v in zip(times, values) if v is not None]
        return out

    def last(self, title, **window):
        return {name: points[-1][1] for name, points in self.frames(title, **window).items()}

    def only_value(self, title, **window):
        (value,) = self.last(title, **window).values()
        return value

    def approx(self, found, wanted):
        self.assertEqual(set(found), set(wanted), found)
        for key, value in wanted.items():
            self.assertAlmostEqual(found[key], value, places=6, msg=f"{key}: {found}")


@unittest.skipUnless(docker_usable(), "docker is needed")
class ExporterPanelsTests(GrafanaPanelReads, unittest.TestCase):
    """HOO-522 exporter-panels: Grafana shows spend by project, by Control4 driver and per project over time, and says how far the exporter has confirmed.

    The samples have the wire shape the finished exporter sends (PERS-1): one sample per minute at the minute's
    end, labelled project, driver and bucket_kind (regular, or late for a cost posted after its minute was sealed),
    plus the infinitary_cost_export_confirmed_through_seconds heartbeat. The store keeps its query cache on, as in
    the cluster. The dashboard file and the cost data source are provisioned into a Grafana of the cluster chart's
    version, and each saved target is sent through its query API at fixed times."""

    # A whole minute an hour back, taken once per run so the store's retention never ages the samples out. Every sample
    # and query time is a whole-minute offset from it, and an hour keeps the newest samples clear of the store's recent-data cache.
    END = int(time.time()) // 60 * 60 - 3600

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack(collector=False, cluster_store=True)
        cls.addClassCleanup(cls.stack.close)
        end = cls.END
        cod = {"project": "COD"}
        cls.samples = [
            (dict(cod, driver="unattributed", bucket_kind="regular"), 1.25, end - 3600),
            # The same minute holds a regular and a late bucket; both count.
            (dict(cod, driver="unattributed", bucket_kind="late"), 0.25, end - 3600),
            (dict(cod, driver="steam", bucket_kind="regular"), 2.0, end - 7200),
            (dict(cod, driver="playstation", bucket_kind="regular"), 2.2, end - 7200),
            (dict(cod, driver="shared", bucket_kind="regular"), 0.5, end - 5400),
            # PERS-13 found Control4 driver work in Scratch, alongside unrelated Scratch work.
            ({"project": "SCR", "driver": "steam", "bucket_kind": "regular"}, 3.5, end - 5400),
            ({"project": "SCR", "driver": "not_applicable", "bucket_kind": "regular"}, 2.0, end - 5400),
            # Older than 24 hours, inside 7 days.
            (dict(cod, driver="steam", bucket_kind="regular"), 4.0, end - 30 * 3600),
            ({"project": "HOO", "driver": "not_applicable", "bucket_kind": "regular"}, 3.0, end - 5400),
            ({"project": "firstmate", "driver": "not_applicable", "bucket_kind": "regular"}, 1.4, end - 4020),
            ({"project": "unattributed", "driver": "not_applicable", "bucket_kind": "regular"}, 0.7, end - 4020),
            # The 7-day window is (end - 7 days, end] in whole minutes: the first sample is out, the next one in.
            (dict(cod, driver="steam", bucket_kind="regular"), 9.0, end - 7 * DAY),
            (dict(cod, driver="steam", bucket_kind="regular"), 0.5, end - 7 * DAY + 60),
        ]
        # A year back at one sample a day, older than the 7-day bars so no total above moves.
        archive = {"project": "archive", "driver": "not_applicable", "bucket_kind": "regular"}
        cls.samples += [(archive, 2.0, end - n * DAY) for n in range(10, 300)]
        cls.stack.import_samples(cls.samples)
        # A resend of the same minutes: the store keeps both copies, so a raw sum would count them twice.
        cls.stack.import_samples(cls.samples)
        cls.stack.import_gauge("infinitary_cost_export_confirmed_through_seconds", end - 900, end)
        # PERS-13: the marker follows a complete snapshot; an unfinished later retag must not leak into it.
        cls.stack.import_samples([({"driver": "steam"}, 315.30, end - 300), ({"driver": "shared"}, 135.76, end - 300),
                                  ({"driver": "unattributed"}, 2.0, end - 300), ({"driver": "playstation"}, 52.70, end - 60)],
                                 "infinitary_control4_driver_cost_all_time_usd")
        cls.stack.import_samples([({"driver": "steam"}, 8, end - 300), ({"driver": "shared"}, 19, end - 300),
                                  ({"driver": "unattributed"}, 1, end - 300), ({"driver": "playstation"}, 2, end - 60)],
                                 "infinitary_control4_driver_unpriced_calls_all_time")
        cls.stack.import_gauge("infinitary_control4_driver_cost_all_time_as_of_seconds", end - 300, end - 300)
        cls.stack.start_grafana()
        # Older samples become searchable a little after newer ones, and the replay doubles the raw total.
        raw = 2 * sum(value for _, value, _ in cls.samples)
        cls.stack.wait_for(
            lambda: [round(v, 6) for v in cls.stack.query("sum(sum_over_time(infinitary_attributed_cost_usd[400d]))", end).values()] == [round(raw, 6)]
            and cls.stack.query("count(infinitary_cost_export_confirmed_through_seconds)", end) != {}
            and cls.stack.query('infinitary_control4_driver_cost_all_time_usd{driver="playstation"}', end) == {(('driver', 'playstation'),): 52.70}
            and cls.stack.query('infinitary_control4_driver_unpriced_calls_all_time{driver="playstation"}', end) == {(('driver', 'playstation'),): 2.0},
            "the samples to be readable",
        )

    def test_the_cost_source_is_kept_out_of_the_dashboards_source_picker_and_every_exporter_panel_ends_where_the_stats_do(self):
        dashboard = self.stack.grafana("/api/dashboards/uid/infinitary-spend")["dashboard"]
        (picker,) = [v for v in dashboard["templating"]["list"] if v["name"] == "datasource"]
        pattern = picker["regex"].strip("/")
        self.assertIsNotNone(re.match(pattern, "victoriametrics"))
        self.assertIsNone(re.match(pattern, "victoriametrics-cost"))
        # A relative override puts a panel's end at now whatever end was selected, away from the stats and bars.
        for title in EXPORTER_PANELS:
            self.assertNotIn("timeFrom", self.panel(title), title)

    def test_no_heartbeat_is_never_drawn_in_the_healthy_colour(self):
        # An empty result has no value to colour, so Grafana colours the "No heartbeat" text with the thresholds' base step.
        for title in ("Exporter confirmed through", "Exporter lag"):
            steps = self.panel(title)["fieldConfig"]["defaults"]["thresholds"]["steps"]
            self.assertNotEqual(steps[0]["color"], "green", title)

    def test_the_panels_read_the_cost_data_source_that_skips_the_stores_query_cache(self):
        for title in EXPORTER_PANELS:
            panel = self.panel(title)
            with self.subTest(panel=title):
                self.assertEqual(panel["datasource"]["uid"], "victoriametrics-cost")
                self.assertEqual(panel["targets"][0]["datasource"]["uid"], "victoriametrics-cost")
        source = self.stack.grafana("/api/datasources/uid/victoriametrics-cost")
        self.assertEqual(source["jsonData"]["customQueryParameters"], "nocache=1")

    def test_spend_by_project_counts_each_minute_once_and_covers_exactly_the_last_7_days(self):
        # The 4.0 sample is in; the 9.0 sample at the window's start minute is out; the 0.5 one after it is in.
        self.approx(self.last("Spend by project"), {"COD": 1.25 + 0.25 + 2.0 + 2.2 + 0.5 + 4.0 + 0.5, "SCR": 5.5, "HOO": 3.0, "firstmate": 1.4, "unattributed": 0.7})

    def test_driver_range_includes_scratch_and_reconciles_to_its_own_total(self):
        # HOO-1060: Scratch Control4 work counts, unrelated Scratch work does not.
        found = self.last("Spend by Control4 driver")
        self.approx(found, {"unattributed": 1.5, "steam": 10.0, "playstation": 2.2, "shared": 0.5})
        self.assertAlmostEqual(self.only_value("Control4 spend in selected range"), 14.2)
        self.assertAlmostEqual(sum(found.values()), self.only_value("Control4 spend in selected range"))

    def test_driver_range_follows_the_selected_range_but_project_stays_on_seven_days(self):
        found = self.last("Spend by Control4 driver", start=self.END - 30 * DAY)
        self.approx(found, {"unattributed": 1.5, "steam": 19.0, "playstation": 2.2, "shared": 0.5})
        self.assertAlmostEqual(self.only_value("Control4 spend in selected range", start=self.END - 30 * DAY), 23.2)
        self.assertEqual(self.last("Spend by project", start=self.END - 30 * DAY), self.last("Spend by project"))

    def test_all_time_driver_snapshot_and_unpriced_calls_ignore_an_incomplete_retag(self):
        # PERS-13: the later sample has no completion marker and must not enter either total.
        costs = self.last("All-time spend by Control4 driver")
        calls = self.last("All-time unpriced calls by Control4 driver")
        self.approx(costs, {"steam": 315.30, "shared": 135.76, "unattributed": 2.0})
        self.approx(calls, {"steam": 8, "shared": 19, "unattributed": 1})
        self.assertAlmostEqual(self.only_value("Control4 spend, all time"), 453.06)
        self.assertEqual(self.only_value("Control4 unpriced calls, all time"), 28)
        self.assertAlmostEqual(sum(costs.values()), 453.06)
        self.assertEqual(sum(calls.values()), 28)
        self.assertEqual(self.only_value("All-time snapshot age"), 300)
        self.assertEqual(self.frames("All-time spend by Control4 driver", end=self.END + 3600), {})
        self.assertEqual(self.frames("All-time unpriced calls by Control4 driver", end=self.END + 3600), {})
        self.assertEqual(self.only_value("All-time snapshot age", end=self.END + 3600), 3900)

    def test_all_time_panels_use_now_when_the_selected_end_is_in_the_future(self):
        # HOO-1060: a future range end must not make a fresh snapshot look stale.
        window = {"end": self.END + DAY, "now": self.END}
        self.approx(self.last("All-time spend by Control4 driver", **window), {"steam": 315.30, "shared": 135.76, "unattributed": 2.0})
        self.approx(self.last("All-time unpriced calls by Control4 driver", **window), {"steam": 8, "shared": 19, "unattributed": 1})
        self.assertAlmostEqual(self.only_value("Control4 spend, all time", **window), 453.06)
        self.assertEqual(self.only_value("Control4 unpriced calls, all time", **window), 28)
        self.assertEqual(self.only_value("All-time snapshot age", **window), 300)

    def test_driver_range_panels_answer_a_year_and_refuse_800_days(self):
        # HOO-1060: both selected-range queries have the same bounded store limit.
        for title in ("Spend by Control4 driver", "Control4 spend in selected range"):
            with self.subTest(panel=title, days=365):
                self.assertTrue(self.last(title, start=self.END - 365 * DAY))
            with self.subTest(panel=title, days=800):
                with self.assertRaisesRegex(AssertionError, "too many points"):
                    self.frames(title, start=self.END - 800 * DAY)

    def test_all_time_rows_reconcile_for_each_subset_of_named_shared_and_unattributed(self):
        # HOO-1060: every subset of these three Control4 categories reconciles independently.
        categories = (("steam", 315.30), ("shared", 135.76), ("unattributed", 1.5))
        origin = self.END - 4 * DAY
        for mask in range(8):
            at = origin + mask * 600
            rows = {name: value for bit, (name, value) in enumerate(categories) if mask & (1 << bit)}
            self.stack.import_samples([({"driver": name}, value, at) for name, value in rows.items()],
                                      "infinitary_control4_driver_cost_all_time_usd")
            self.stack.import_gauge("infinitary_control4_driver_cost_all_time_as_of_seconds", at, at)
        def snapshots_readable():
            # A wider read can find this marker by its index entry on a different UTC day.
            # Wait for each case to be searchable on its own before asking Grafana.
            for mask in range(8):
                at = origin + mask * 600
                marker = self.stack.get(
                    "/api/v1/query", query="last_over_time(infinitary_control4_driver_cost_all_time_as_of_seconds[1s])",
                    time=str(at), nocache="1",
                )["data"]["result"]
                if len(marker) != 1 or float(marker[0]["value"][1]) != at:
                    return False
                if mask:
                    costs = self.stack.get(
                        "/api/v1/query", query="count(last_over_time(infinitary_control4_driver_cost_all_time_usd[1s]))",
                        time=str(at), nocache="1",
                    )["data"]["result"]
                    if len(costs) != 1 or float(costs[0]["value"][1]) != mask.bit_count():
                        return False
            return True
        self.stack.wait_for(snapshots_readable, "the snapshot markers and costs to be readable")
        for mask in range(8):
            with self.subTest(mask=mask):
                at = origin + mask * 600
                rows = {name: value for bit, (name, value) in enumerate(categories) if mask & (1 << bit)}
                self.approx(self.last("All-time spend by Control4 driver", start=at - 3600, end=at), rows)
                totals = self.last("Control4 spend, all time", start=at - 3600, end=at)
                if rows:
                    self.assertAlmostEqual(next(iter(totals.values())), sum(rows.values()))
                else:
                    self.assertEqual(totals, {})

    def test_the_rolling_chart_answers_over_a_year_with_a_point_a_day_at_most_and_the_store_refuses_ranges_past_its_limit(self):
        # The archive project has a sample a day, so every day's 24-hour window has one whatever the minute the run starts at.
        found = self.frames("Project spend, rolling 24 hours", start=self.END - 365 * DAY)
        self.assertIn("archive", found)
        self.assertTrue(all(value == 2.0 for _, value in found["archive"]), found["archive"])
        self.assertGreater(len(found["archive"]), 250)
        # Grafana's step floor is a day at this range: a year is 366 points, never one a minute.
        for name, points in found.items():
            self.assertLessEqual(len(points), 366, name)
        # 1.1 million one-minute points is 763 days; the panel then shows the store's refusal, never a partial chart.
        with self.assertRaisesRegex(AssertionError, "too many points"):
            self.frames("Project spend, rolling 24 hours", start=self.END - 800 * DAY)

    def test_the_rolling_chart_holds_a_sample_for_exactly_24_hours_and_counts_regular_and_late_of_one_minute_together(self):
        # One-minute steps around the 1.25 + 0.25 minute, read from the store as the saved query asks.
        (target,) = self.panel("Project spend, rolling 24 hours")["targets"]
        at = self.END - 3600
        answer = self.stack.get(
            "/api/v1/query_range", query=target["expr"],
            start=str(at - 120), end=str(at + DAY + 120), step="60", nocache="1",
        )
        cod = {int(t): float(v) for t, v in next(r["values"] for r in answer["data"]["result"] if r["metric"].get("project") == "COD")}
        unattributed_driver_cost = 1.5
        before, first, last, after = cod[at - 60], cod[at], cod[at + DAY - 60], cod.get(at + DAY, 0)
        # Nothing else enters the window at `at` or leaves it a day later, so each step is this minute's 1.25 + 0.25.
        self.assertAlmostEqual(first - before, unattributed_driver_cost, places=6)
        self.assertAlmostEqual(last - after, unattributed_driver_cost, places=6)

    def test_a_cost_posted_late_into_a_window_already_drawn_shows_in_the_next_read(self):
        # Older than 7 days, so this test's write changes no bar total another test reads.
        window = (self.END - 21 * DAY, self.END - 20 * DAY + 7200)
        before = self.last("Project spend, rolling 24 hours", start=window[0], end=window[1])
        self.stack.import_samples([({"project": "HOO", "driver": "not_applicable", "bucket_kind": "late"}, 5.0, window[1] - 3600)])
        self.stack.wait_for(lambda: self.stack.query('count_over_time(infinitary_attributed_cost_usd{project="HOO",bucket_kind="late"}[400d])', self.END) != {}, "the late sample to be readable")
        after = self.frames("Project spend, rolling 24 hours", start=window[0], end=window[1])
        self.assertAlmostEqual(after["HOO"][-1][1], before.get("HOO", 0) + 5.0, places=6)

    def test_the_coverage_panels_show_the_confirmed_minute_and_the_lag_and_say_no_heartbeat_when_there_is_none(self):
        confirmed = self.END - 900
        self.assertEqual(self.only_value("Exporter confirmed through"), confirmed * 1000)
        self.assertEqual(self.only_value("Exporter lag"), 900)
        # A window that ends before the first heartbeat has no value to show: no data, not zero.
        self.assertEqual(self.frames("Exporter lag", start=self.END - 3 * DAY, end=self.END - 2 * DAY), {})


MARKER = "infinitary_task_counts_complete_since_seconds"


def write_snapshots(stack, families, series, times, origin, extra=(), unmarked=()):
    """Writes what the home exporter sends (PERS-9): at each grid time every series it has, and after them one marker whose value is the origin.

    `series` is {labels: value_at(time) or None}, where None is a series not yet sent. `extra` is [(name, labels, value, time)]
    written with no marker, as a snapshot still half written; `unmarked` is the grid times whose series are written with no marker. Everything is sent twice, as a catch-up pass leaves duplicate
    samples with the same value. Returns the number of samples written per name."""
    counts = {}
    for name, label in families.items():
        samples = [
            ({"project": project, label: "merged"}, value, when)
            for when in times for project, value_at in series.items()
            if (value := value_at(when)) is not None
        ]
        samples += [(labels, value, when) for extra_name, labels, value, when in extra if extra_name == name]
        stack.import_samples(samples, name)
        stack.import_samples(samples, name)
        counts[name] = 2 * len(samples)
    marks = [({}, origin, when) for when in times if when not in unmarked]
    stack.import_samples(marks, MARKER)
    stack.import_samples(marks, MARKER)
    counts[MARKER] = 2 * len(marks)
    return counts


def wait_for_samples(stack, counts):
    # The store keeps an index for each month and caches "no series" in each for about 10 seconds. A read before the samples
    # are searchable leaves that answer in one month's index after the other month's has let the count below pass.
    stack.flush()
    # Older partitions become searchable after newer ones, and a long query read before then caches a short answer.
    stack.wait_for(
        lambda: all(stack.query(f"sum(count_over_time({name}[800d]))") == {(): float(count)} for name, count in counts.items()),
        "every sample to be readable",
        seconds=120,
    )


@unittest.skipUnless(docker_usable(), "docker is needed")
class WaitForSamplesTests(unittest.TestCase):
    """HOO-1642: the store keeps an index for each month, and each caches "no series" until its own 10 second timer."""

    def test_every_month_answers_for_its_own_days_once_the_wait_is_over(self):
        stack = Stack(collector=False, cluster_store=True)
        self.addCleanup(stack.close)
        older, newer = (int(time.time()) - days * DAY for days in (100, 65))
        # A month's first write creates its index and starts its timer. Apart like this, one clears while the other has not.
        stack.import_samples([({}, 1, older)], "opens_the_older_month")
        time.sleep(5)
        stack.import_samples([({}, 1, newer)], "opens_the_newer_month")
        stack.import_samples([({}, 1, older), ({}, 1, newer)], MARKER)
        # Too soon to find the samples, so both months cache that there are none.
        for at in (older, newer):
            stack.query(MARKER, at=at)
        wait_for_samples(stack, {MARKER: 2})
        for at in (older, newer):
            self.assertEqual(stack.query(MARKER, at=at), {(): 1.0})


@unittest.skipUnless(docker_usable(), "docker is needed")
class TaskPanelsTests(GrafanaPanelReads, unittest.TestCase):
    """The Tasks and pull requests row: Infinitary tasks completed and pull requests merged, from the running totals the home exporter sends.

    The samples are the exporter's wire shape (PERS-9): infinitary_tasks_closed_total{project, reason} and
    infinitary_changes_merged_total{project, kind} at 5-minute UTC grid points, each followed by the marker
    infinitary_task_counts_complete_since_seconds whose value is the record's origin. The fixture has a snapshot at every
    UTC midnight and at END, 6 hours after the last one, for each of 400 days, sent twice. Each day's closes happen
    between its midnight and END's hour. The totals are not counters: deleting a task lowers one, which a counter-reset
    reading (increase) would count as a whole new total. Two projects start inside the range and are absent before it.
    The store runs with the cluster's point and memory limits and query cache."""

    M = (int(time.time()) - 8 * 3600) // DAY * DAY
    END = M + 6 * 3600
    DIP_DAYS_AGO = 10
    # Tasks and pull requests COD closed in the hours since the last midnight, on top of the day's usual.
    BURST = 4
    TASKS_NOT_COUNTED = [("HOO", "superseded", 5), ("HOO", "cancelled", 7)]
    COD_REASONS = ["answered", "released", "finished", "landed", "settled"]
    # The exporter sent no snapshot on these days: no sample and no marker at their midnight or at END's hour.
    PAUSE = range(51, 60)
    # The record's first counted close, in the morning of the day 399 days back; the first marker is the grid point after it.
    ORIGIN = END - 399 * DAY - 3600

    @classmethod
    def total_at_end_hour(cls, days_ago, per_day, dip, burst):
        """A project's running total at END's hour `days_ago` days back: per_day more each day, `dip` fewer once the deletion has happened, and the burst that closed since the last midnight."""
        return per_day * (400 - days_ago) - (dip if days_ago < cls.DIP_DAYS_AGO else 0) + (cls.BURST if burst and days_ago == 0 else 0)

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack(collector=False, cluster_store=True)
        cls.addClassCleanup(cls.stack.close)
        # Counted: HOO merged 2 a day with 3 tasks deleted on the dip day; COD 1 a day for each of five reasons. Not counted: superseded and a dropped reason.
        task_reasons = [("HOO", "merged", 2, 3, False)] + [("COD", reason, 1, 0, reason == "answered") for reason in cls.COD_REASONS] + [(p, r, rate, 0, False) for p, r, rate in cls.TASKS_NOT_COUNTED]
        change_kinds = [("HOO", "merged", 1, 2, False), ("COD", "merged", 1, 1, True), ("HOO", "landed", 3, 0, False), ("HOO", "closed", 4, 0, False)]
        # LATE and NOON are absent before the day each starts (a total there counts 0).
        late, noon = {5: 20, 4: 20, 3: 20, 2: 22, 1: 22, 0: 22}, {3: 7, 2: 7, 1: 7, 0: 7}
        late_prs, noon_prs = {4: 10, 3: 10, 2: 10, 1: 12, 0: 12}, {2: 3, 1: 3, 0: 3}
        cls.GRID = sorted(
            {cls.END - n * DAY for n in range(0, 400) if n not in cls.PAUSE}
            | {cls.M - n * DAY for n in range(0, 399) if n not in cls.PAUSE}
        )
        counts = {}
        for name, label, group, starters in (
            ("infinitary_tasks_closed_total", "reason", task_reasons, {("LATE", "merged"): late, ("NOON", "settled"): noon}),
            ("infinitary_changes_merged_total", "kind", change_kinds, {("LATE", "merged"): late_prs, ("NOON", "merged"): noon_prs}),
        ):
            series = {}
            for project, value, per_day, dip, burst in group:
                totals = {n: cls.total_at_end_hour(n, per_day, dip, burst) for n in range(0, 401)}
                series[(project, value)] = totals
            series.update(starters)
            samples, marks = [], []
            for when in cls.GRID:
                marks.append(({}, cls.ORIGIN, when))
                for (project, value), totals in series.items():
                    n = (cls.END - when) // DAY if (when - cls.END) % DAY == 0 else (cls.M - when) // DAY + 1
                    if n in totals:
                        samples.append(({"project": project, label: value}, totals[n], when))
            cls.stack.import_samples(samples, name)
            cls.stack.import_samples(samples, name)
            counts[name] = 2 * len(samples)
            cls.stack.import_samples(marks, MARKER)
            cls.stack.import_samples(marks, MARKER)
        counts[MARKER] = 4 * len(cls.GRID)
        cls.stack.start_grafana()
        wait_for_samples(cls.stack, counts)

    def tasks_expected(self, days):
        """What Tasks completed shows for the `days` days before END, worked out from the fixture's rates."""
        return (
            2 * days - (3 if days >= self.DIP_DAYS_AGO else 0)
            + len(self.COD_REASONS) * days + self.BURST
            + (22 + 7 if days >= 7 else 0)
        )

    def prs_expected(self, days):
        dip = self.DIP_DAYS_AGO
        return days - (2 if days >= dip else 0) + days - (1 if days >= dip else 0) + self.BURST + (12 + 3 if days >= 7 else 0)

    def stat(self, title, days):
        return self.only_value(title, start=self.END - days * DAY)

    def test_every_new_panel_reads_the_victoriametrics_source_the_dashboard_picks(self):
        for title in TASK_PANELS:
            panel = self.panel(title)
            with self.subTest(panel=title):
                self.assertEqual(panel["datasource"]["uid"], "${datasource}")
                self.assertEqual(panel["targets"][0]["datasource"]["uid"], "${datasource}")

    def test_tasks_completed_counts_the_six_done_reasons_over_30_days_and_a_year_with_a_resend_and_a_dip(self):
        # Superseded and cancelled add nothing; LATE and NOON add their first counts although neither has a total before it.
        for days in (30, 365):
            with self.subTest(days=days):
                self.assertEqual(self.stat("Tasks completed", days), self.tasks_expected(days))

    def test_pull_requests_merged_counts_only_the_merged_kind_over_30_days_and_a_year(self):
        for days in (30, 365):
            with self.subTest(days=days):
                self.assertEqual(self.stat("Pull requests merged", days), self.prs_expected(days))

    def test_a_dip_lowers_the_count_of_a_range_that_holds_it_and_a_range_before_or_after_it_is_not_touched(self):
        for days in (7, 14):
            with self.subTest(days=days):
                self.assertEqual(self.stat("Tasks completed", days), self.tasks_expected(days))
        # Ends 12 days back: no deletion yet, no burst, and the two starters not yet begun.
        self.assertEqual(
            self.only_value("Tasks completed", start=self.END - 42 * DAY, end=self.END - 12 * DAY),
            2 * 30 + len(self.COD_REASONS) * 30,
        )

    def bars(self, title, span):
        return self.frames(title, start=self.END - span * DAY)

    def expected_steps(self, span):
        """The UTC-midnight steps of a range whose bar has a snapshot at both its ends. A bar is cut at the range's start and end."""
        start, end = self.END - span * DAY, self.END
        return [
            step for step in range(start // DAY * DAY, end // DAY * DAY + 1, DAY)
            if max(step, start) in self.GRID and min(step + DAY, end) in self.GRID
        ]

    def test_the_per_day_charts_have_every_supported_day_and_the_30_day_bars_add_up_to_their_stat(self):
        for title, stat in (("Tasks completed per day", "Tasks completed"), ("Pull requests merged per day", "Pull requests merged")):
            for span in (30, 365):
                with self.subTest(panel=title, days=span):
                    found = self.bars(title, span)
                    self.assertTrue({"HOO", "COD", "LATE", "NOON"} <= set(found) if span == 30 else {"HOO", "COD"} <= set(found), set(found))
                    for project in ("HOO", "COD"):
                        self.assertEqual([t for t, _ in found[project]], self.expected_steps(span), project)
                    if span == 30:
                        self.assertEqual(sum(v for points in found.values() for _, v in points), self.stat(stat, span))

    def test_a_year_of_bars_leaves_the_pause_as_a_gap_and_never_shows_it_as_one_days_change(self):
        # The pause is 9 days with no snapshot; the 10 days whose start or end falls in it have no bar, and every bar kept is one whole day.
        for title, whole_day in (("Tasks completed per day", {"COD": {5.0}, "HOO": {2.0, -1.0}}), ("Pull requests merged per day", {"HOO": {1.0, -1.0}, "COD": {0.0, 1.0}})):
            with self.subTest(panel=title):
                found = self.bars(title, 365)
                for project, allowed in whole_day.items():
                    interior = found[project][1:-1]
                    self.assertTrue(set(v for _, v in interior) <= allowed, (project, sorted(set(v for _, v in interior))))
                    every_step = set(range((self.END - 365 * DAY) // DAY * DAY, self.END // DAY * DAY + 1, DAY))
                    self.assertEqual(sorted(every_step - {t for t, _ in found[project]}), sorted(self.M - n * DAY for n in range(min(self.PAUSE), max(self.PAUSE) + 2)))

    def joined_slots(self, title, start, end):
        """The rows the bar chart draws: the panel's own join (read from its saved transformation) over the count query and the grid query.
        {slot: {project: value}}, with a project absent from a slot that has no bar for it."""
        (join,) = self.panel(title)["transformations"]
        self.assertEqual((join["id"], join["options"]), ("joinByField", {"byField": "Time", "mode": "outer"}))
        counts, grid = self.frames(title, start=start, end=end), self.frames(title, start=start, end=end, ref="B")
        slots = {t: {} for points in grid.values() for t, _ in points}
        for project, points in counts.items():
            for t, v in points:
                slots.setdefault(t, {})[project] = v
        return slots

    def test_each_day_overlapping_the_range_is_one_slot_and_an_unsupported_day_is_an_empty_slot(self):
        # Intent: the captain chose to show both partial days and leave unsupported days blank. A bar chart draws one
        # category per joined row, so the rule is on the joined rows: one per overlapping day, no value where unsupported.
        pause_days = [self.M - n * DAY for n in range(min(self.PAUSE), max(self.PAUSE) + 2)]
        for title in ("Tasks completed per day", "Pull requests merged per day"):
            with self.subTest(panel=title, case="a year with a nine-day pause"):
                start = self.END - 365 * DAY
                slots = self.joined_slots(title, start, self.END)
                self.assertEqual(sorted(slots), list(range(start // DAY * DAY, self.END // DAY * DAY + 1, DAY)))
                self.assertEqual(sorted(t for t, values in slots.items() if not values), sorted(pause_days))
            with self.subTest(panel=title, case="a range from one midnight to the next"):
                slots = self.joined_slots(title, self.M - DAY, self.M)
                self.assertEqual(list(slots), [self.M - DAY])
                self.assertTrue(slots[self.M - DAY], "the one day has its count")
            with self.subTest(panel=title, case="a range inside the pause"):
                inside = self.M - 54 * DAY
                slots = self.joined_slots(title, inside, inside + 2 * DAY + 3600)
                self.assertEqual(sorted(slots), [inside, inside + DAY, inside + 2 * DAY])
                self.assertEqual(list(slots.values()), [{}, {}, {}])

    def test_the_grid_stays_a_drawn_numeric_field_so_a_range_without_bars_is_empty_slots_not_an_error(self):
        # Intent: a range with no supported day must show empty date slots; Grafana raises "No numeric fields found" when
        # the grid is hidden from the visualization, since the count series are then all that is numeric.
        for title in ("Tasks completed per day", "Pull requests merged per day"):
            with self.subTest(panel=title):
                (override,) = [o for o in self.panel(title)["fieldConfig"]["overrides"] if o["matcher"] == {"id": "byName", "options": "grid"}]
                hidden = next(p["value"] for p in override["properties"] if p["id"] == "custom.hideFrom")
                self.assertEqual(hidden, {"legend": True, "tooltip": True, "viz": False})
                self.assertEqual(self.panel(title)["type"], "barchart")
                # Intent: a day with no count is a blank slot, not a zero. A grid on the counts' axis and stacking group makes
                # Grafana fill every missing count with 0; its own hidden axis keeps it out of that group.
                placement = next(p["value"] for p in override["properties"] if p["id"] == "custom.axisPlacement")
                self.assertEqual(placement, "hidden")
                self.assertNotIn("stacking", self.panel(title)["fieldConfig"]["defaults"]["custom"])
                # Intent: a 30-day or longer range thins the date labels; Grafana fills the skipped labels with the field's
                # noValue text, so "No data" printed over the dates until the charts stopped setting it.
                self.assertNotIn("noValue", self.panel(title)["fieldConfig"]["defaults"])

    def test_a_stat_whose_start_or_end_falls_in_the_pause_is_unavailable_not_zero(self):
        in_pause = self.END - 55 * DAY
        for title in ("Tasks completed", "Pull requests merged"):
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=in_pause), {})
                self.assertEqual(self.frames(title, start=self.END - 100 * DAY, end=in_pause), {})
                # Outside the pause the same panel has a number again.
                self.assertTrue(self.frames(title, start=self.END - 30 * DAY))

    def test_a_range_that_starts_before_the_record_counts_from_zero(self):
        # 420 days back is before the origin, 399 days back; the end totals are all of the record.
        everything_tasks = 2 * 400 - 3 + len(self.COD_REASONS) * 400 + self.BURST + 22 + 7
        everything_prs = 400 - 2 + 400 - 1 + self.BURST + 12 + 3
        for days in (420, 730):
            with self.subTest(days=days):
                self.assertEqual(self.stat("Tasks completed", days), everything_tasks)
                self.assertEqual(self.stat("Pull requests merged", days), everything_prs)

    def test_a_chart_over_a_range_that_starts_before_the_origin_begins_with_a_bar_from_a_known_zero(self):
        # The origin is in the morning 399 days back; the first snapshot is at that day's END hour and the day's midnight has none.
        # The bar of that day starts from zero by the origin rule and ends at the next midnight's snapshot: HOO's 2 and COD's five reasons.
        found = self.frames("Tasks completed per day", start=self.END - 420 * DAY)
        self.assertEqual(found["HOO"][0], (self.M - 399 * DAY, 2.0))
        self.assertEqual(found["COD"][0], (self.M - 399 * DAY, float(len(self.COD_REASONS))))

    def test_a_series_new_inside_the_range_has_its_first_count_in_its_bars(self):
        late = self.bars("Tasks completed per day", 30)["LATE"]
        noon = self.bars("Tasks completed per day", 30)["NOON"]
        self.assertEqual(sum(v for _, v in late), 22)
        self.assertEqual(sum(v for _, v in noon), 7)
        merged = self.bars("Pull requests merged per day", 30)
        self.assertEqual(sum(v for _, v in merged["LATE"]), 12)
        self.assertEqual(sum(v for _, v in merged["NOON"]), 3)

    def test_a_days_bar_is_that_days_change_so_the_dip_day_is_negative_and_an_untouched_day_reads_zero(self):
        # The first and last bars are the range's edges; every bar between is a whole UTC day.
        def whole_days(found, project):
            return [v for _, v in found[project][1:-1]]

        tasks = self.bars("Tasks completed per day", 30)
        self.assertEqual(set(whole_days(tasks, "COD")), {float(len(self.COD_REASONS))})
        self.assertEqual(sorted(set(whole_days(tasks, "HOO"))), [-1.0, 2.0])
        self.assertEqual(whole_days(tasks, "HOO").count(-1.0), 1)
        merged = self.bars("Pull requests merged per day", 30)
        self.assertEqual(sorted(set(whole_days(merged, "HOO"))), [-1.0, 1.0])
        self.assertEqual(sorted(set(whole_days(merged, "COD"))), [0.0, 1.0])

    def test_the_last_bar_holds_what_closed_since_the_last_midnight(self):
        # COD's last day is its five reasons at 1 each, plus the burst of 4 sent since midnight; a bar that stopped at the midnight would read 5 (tasks) or 1 (pull requests).
        self.assertEqual(self.bars("Tasks completed per day", 30)["COD"][-1][1], len(self.COD_REASONS) + self.BURST)
        self.assertEqual(self.bars("Pull requests merged per day", 30)["COD"][-1][1], 1 + self.BURST)


@unittest.skipUnless(docker_usable(), "docker is needed")
class TaskPanelGapTests(GrafanaPanelReads, unittest.TestCase):
    """The Tasks and pull requests row where the exporter's snapshots have holes: what a stat or a bar shows when it cannot know.

    Snapshots (PERS-9) are at every UTC midnight 100 days back and at END, 6 hours after the last one, M. The origin is 300 days
    back, so the store holds nothing before the 100th midnight, as if older samples had been pruned. Each family has four projects:
    S steady, 10 a day, and 5 closed by END; G, 20 until the midnight 41 days back and 21 after, with no snapshot at the midnight
    40 days back, the series of the midnight 70 days back with no marker (a snapshot that never finished), and two snapshots 15 minutes apart at noon 90 days back (S 2105, then 2106); N, new 31 days back (absent before it); and V, deleted down to 0 from 20 days back. A snapshot of S alone
    with no marker is half written, 50 minutes ago; a complete one is 60 minutes ago."""

    M = (int(time.time()) - 8 * 3600) // DAY * DAY
    END = M + 6 * 3600
    ORIGIN = M - 300 * DAY
    MISSING = 40
    UNMARKED = 70
    MIDDAY = M - 90 * DAY + 12 * 3600
    FAMILIES = {
        "infinitary_tasks_closed_total": ("reason", "Tasks completed", "Tasks completed per day"),
        "infinitary_changes_merged_total": ("kind", "Pull requests merged", "Pull requests merged per day"),
    }

    @classmethod
    def midnight(cls, n):
        return cls.M - n * DAY

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack(collector=False, cluster_store=True)
        cls.addClassCleanup(cls.stack.close)
        now = int(time.time())
        cls.FRESH = (now - 3600) // 300 * 300
        cls.PARTIAL = cls.FRESH + 600
        mids = {cls.midnight(n): n for n in range(100, -1, -1) if n != cls.MISSING}
        # At END each project's total is what it was at the last midnight plus what closed since; the complete snapshot 60 minutes ago repeats it with S's 5 more.
        by_midnight = {
            "S": lambda n: 10 * (300 - n), "G": lambda n: 20 if n >= 41 else 21,
            "N": lambda n: None if n > 30 else 3, "V": lambda n: 40 if n > 20 else 0,
        }
        at_end = {"S": 3005, "G": 21, "N": 3, "V": 0}
        at_fresh = dict(at_end, S=3010)

        midday = {cls.MIDDAY: dict(at_end, S=2105, G=20, N=None, V=40), cls.MIDDAY + 900: dict(at_end, S=2106, G=20, N=None, V=40)}

        def total_of(project):
            def at(when):
                if when in midday:
                    return midday[when][project]
                if when == cls.END:
                    return at_end[project]
                if when == cls.FRESH:
                    return at_fresh[project]
                return by_midnight[project](mids[when])
            return at

        series = {project: total_of(project) for project in by_midnight}
        times = sorted([*mids, cls.END, cls.FRESH, *midday])
        counts = {MARKER: 0}
        for name, (label, _, _) in cls.FAMILIES.items():
            written = write_snapshots(cls.stack, {name: label}, series, times, cls.ORIGIN, unmarked={cls.midnight(cls.UNMARKED)}, extra=[(name, {"project": "S", label: "merged"}, 3011, cls.PARTIAL)])
            counts[name] = written[name]
        counts[MARKER] = 2 * (len(times) - 1) * len(cls.FAMILIES)
        cls.stack.start_grafana()
        wait_for_samples(cls.stack, counts)

    def stat(self, family, **window):
        return self.last(self.FAMILIES[family][1], **window)

    def charts(self):
        return {name: chart for name, (_, _, chart) in self.FAMILIES.items()}

    def test_a_stat_over_a_day_with_no_snapshot_counts_the_change_a_bar_cannot_place(self):
        # From the midnight 50 days back: S 10 a day and 5 by END, G's one, N's 3 and V's drop of 40.
        # The two blank days below take S's 20 with them, and G's one is in neither.
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                start = self.midnight(50)
                self.assertEqual(next(iter(self.last(title, start=start, end=self.END).values())), 505 + 1 + 3 - 40)
                bars = self.frames(chart, start=start, end=self.END)
                self.assertEqual(sum(v for points in bars.values() for _, v in points), 485 + 3 - 40)

    def test_the_two_days_around_a_day_with_no_snapshot_are_blank_in_every_chart(self):
        # The bar for the day before the gap ends at the missing snapshot and the bar for the day after starts at it.
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                found = self.frames(chart, start=self.midnight(50), end=self.END)
                steps = set(range(self.midnight(50), self.M + DAY, DAY))
                self.assertEqual(steps - {t for t, _ in found["S"]}, {self.midnight(41), self.midnight(40)})

    def test_a_snapshot_whose_series_arrived_without_its_marker_is_not_a_total(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                found = self.frames(chart, start=self.midnight(80), end=self.END)
                steps = set(range(self.midnight(80), self.M + DAY, DAY))
                self.assertEqual(steps - {t for t, _ in found["S"]}, {self.midnight(n) for n in (71, 70, 41, 40)})
                self.assertEqual(self.frames(title, start=self.midnight(70), end=self.END), {})

    def test_a_series_absent_at_a_snapshot_counts_zero_and_one_deleted_to_zero_is_a_drop(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                found = self.frames(chart, start=self.midnight(50), end=self.END)
                self.assertEqual(found["N"], [(self.midnight(31), 3.0)] + [(self.midnight(n), 0.0) for n in range(30, 0, -1)] + [(self.M, 0.0)])
                self.assertEqual({t: v for t, v in found["V"] if v}, {self.midnight(21): -40.0})

    def test_a_stat_whose_start_or_end_falls_on_a_missing_snapshot_is_unavailable_not_zero(self):
        for name, (_, title, _) in self.FAMILIES.items():
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=self.midnight(40), end=self.END), {})
                self.assertEqual(self.frames(title, start=self.midnight(60), end=self.midnight(40)), {})
                self.assertTrue(self.frames(title, start=self.midnight(39), end=self.END))

    def test_a_start_before_the_origin_counts_from_zero_and_one_after_it_with_no_snapshot_is_unavailable(self):
        # The store holds nothing before the midnight 100 days back, but the origin is 300 days back.
        for name, (_, title, _) in self.FAMILIES.items():
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=self.M - 150 * DAY, end=self.END), {})
                self.assertEqual(next(iter(self.last(title, start=self.M - 320 * DAY, end=self.END).values())), 3005 + 21 + 3 + 0)

    def test_a_historical_range_edge_needs_a_snapshot_at_its_own_grid_point(self):
        # A closure at 12:03 falls between the 12:00 snapshot and the one at 12:15; nothing at 12:05 or 12:10 can say when it happened.
        for name, (_, title, _) in self.FAMILIES.items():
            with self.subTest(panel=title):
                self.assertEqual(next(iter(self.last(title, start=self.MIDDAY, end=self.MIDDAY + 900).values())), 1)
                self.assertEqual(self.frames(title, start=self.MIDDAY + 600, end=self.MIDDAY + 900), {})
                self.assertEqual(self.frames(title, start=self.MIDDAY + 300, end=self.MIDDAY + 900), {})
                self.assertEqual(self.frames(title, start=self.MIDDAY, end=self.MIDDAY + 600), {})

    def test_a_historical_edge_after_a_snapshot_with_no_marker_of_its_own_is_unavailable(self):
        for name, (_, title, _) in self.FAMILIES.items():
            with self.subTest(panel=title):
                # FRESH has a complete snapshot; five minutes later has none; PARTIAL has S's series but no marker.
                self.assertEqual(next(iter(self.last(title, start=self.midnight(50), end=self.FRESH + 100).values())), 3010 - 2500 + 1 + 3 - 40)
                self.assertEqual(self.frames(title, start=self.midnight(50), end=self.FRESH + 300), {})
                self.assertEqual(self.frames(title, start=self.midnight(50), end=self.PARTIAL), {})

    def test_a_range_ending_exactly_on_a_midnight_keeps_the_bar_of_the_day_before_it(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                start, end = self.midnight(50), self.midnight(30)
                found = self.frames(chart, start=start, end=end)
                # The bar of the day before the end midnight is there; a step on the end itself is a bar of no length.
                self.assertEqual(dict(found["S"])[self.midnight(31)], 10.0)
                self.assertEqual(dict(found["S"]).get(self.midnight(30), 0.0), 0.0)
                # S 10 a day for 20 days, G's one and N's 3 (V's drop is later); the two blank days (20) and G's one are in no bar.
                self.assertEqual(next(iter(self.last(title, start=start, end=end).values())), 200 + 1 + 3)
                self.assertEqual(sum(v for points in found.values() for _, v in points), 180 + 3)

    def test_a_chart_over_the_whole_two_years_the_store_keeps_still_has_a_bar_for_each_day(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                # 99 whole days from the midnight 100 days back to the one 1 day back, less the two blank around the gap, and the last partial one.
                times = [t for t, _ in self.frames(chart, start=self.END - 730 * DAY, end=self.END)["S"]]
                expected = [self.midnight(n) for n in range(100, -1, -1) if n not in (71, 70, 41, 40)]
                self.assertEqual(times, expected)
                # A panel that allowed 50 points would have Grafana draw weeks, which the day-long bars would then skip.
                widened = [t for t, _ in self.frames(chart, start=self.END - 730 * DAY, end=self.END, max_points=50)["S"]]
                self.assertNotEqual(set(b - a for a, b in zip(widened, widened[1:])), {DAY})


class TwoFamilyFixture(GrafanaPanelReads):
    """A small store for one question each: midnights M-3 days to M and END (6 hours after M), a few series, and what a subclass adds.

    A snapshot of the exporter (PERS-9) has every series it has and a marker. A family with no series at a snapshot is a
    complete empty one: the marker alone says it is zero."""

    M = (int(time.time()) - 8 * 3600) // DAY * DAY
    END = M + 6 * 3600
    ORIGIN = M - 5 * DAY
    FAMILIES = TaskPanelGapTests.FAMILIES

    @classmethod
    def build(cls, steady, appearing=None, extra_times=(), extra=(), unmarked=(), live=None, skip=()):
        """`live` is a function of the newest snapshot's time returning (extra_times, extra); the newest snapshot is stamped after Grafana is up, so its age does not depend on how long Docker took to start.

        `steady` is the family whose series exist at every snapshot (10 a day for S); `appearing` the family whose series first exist at END (1 for P), or None for both steady."""
        cls.stack = Stack(collector=False, cluster_store=True)
        cls.addClassCleanup(cls.stack.close)
        if live:
            cls.stack.start_grafana()
            cls.NEWEST = (int(time.time()) - 360) // 300 * 300
            extra_times, extra = live(cls.NEWEST)
        midnights = [cls.M - n * DAY for n in range(3, -1, -1) if cls.M - n * DAY not in skip]
        times = sorted({*midnights, cls.END, *extra_times})
        counts = {MARKER: 0}
        for name, (label, _, _) in cls.FAMILIES.items():
            if name == appearing:
                series = {"P": lambda when: 1 if when == cls.END else None}
            else:
                series = {"S": lambda when: 10 * 4 + 5 if when >= cls.END else 10 * (4 + (when - cls.M) // DAY)}
            written = write_snapshots(cls.stack, {name: label}, series, times, cls.ORIGIN, extra=[e for e in extra if e[0] == name], unmarked=unmarked)
            counts[name] = written[name]
        counts[MARKER] = 2 * (len(times) - len(unmarked)) * len(cls.FAMILIES)
        if not live:
            cls.stack.start_grafana()
        wait_for_samples(cls.stack, counts)


@unittest.skipUnless(docker_usable(), "docker is needed")
class EmptyTasksFamilyTests(TwoFamilyFixture, unittest.TestCase):
    """HOO-671 review: a snapshot with no series of a family is that family at zero, not an unknown start. Tasks closed first at END."""

    ABSENT = "infinitary_tasks_closed_total"

    @classmethod
    def setUpClass(cls):
        cls.build(steady="infinitary_changes_merged_total", appearing=cls.ABSENT)

    def test_the_first_count_of_a_family_with_no_series_before_it_is_in_the_stat_and_the_bar(self):
        _, title, chart = self.FAMILIES[self.ABSENT]
        self.assertEqual(self.only_value(title, start=self.M - 2 * DAY, end=self.END), 1)
        found = self.frames(chart, start=self.M - 2 * DAY, end=self.END)
        self.assertEqual(found, {"P": [(self.M, 1.0)]})

    def test_the_other_family_is_not_changed_by_it(self):
        (name,) = [n for n in self.FAMILIES if n != self.ABSENT]
        _, title, chart = self.FAMILIES[name]
        self.assertEqual(self.only_value(title, start=self.M - 2 * DAY, end=self.END), 2 * 10 + 5)
        self.assertEqual([v for _, v in self.frames(chart, start=self.M - 2 * DAY, end=self.END)["S"]], [10.0, 10.0, 5.0])


@unittest.skipUnless(docker_usable(), "docker is needed")
class EmptyPullRequestsFamilyTests(EmptyTasksFamilyTests):
    """The same, with pull requests merged first at END."""

    ABSENT = "infinitary_changes_merged_total"

    @classmethod
    def setUpClass(cls):
        cls.build(steady="infinitary_tasks_closed_total", appearing=cls.ABSENT)


class LiveTailFixture(TwoFamilyFixture):
    """The newest marker trails now by 1 to 11 minutes (PERS-9); the fixture stamps it 6 to 11 minutes old once Grafana is up, so a range that ends now may read the newest complete snapshot up to 15 minutes old."""

    NEWEST = None


@unittest.skipUnless(docker_usable(), "docker is needed")
class LiveMidnightTests(TwoFamilyFixture, unittest.TestCase):
    """HOO-671 review: a range that ends on a midnight the exporter has not written yet reads the complete snapshot of 23:55, in the bars as in the stat.

    The clock is pinned (`now`) to 1 minute after that midnight, which the real clock cannot be set to without waiting for one.
    Q is a project that closed 3 in the minutes before 23:55; there is no snapshot at the midnight itself."""

    MID = TwoFamilyFixture.M - DAY

    @classmethod
    def setUpClass(cls):
        extra = [(name, {"project": "Q", label: "merged"}, 3, cls.MID - 300) for name, (label, _, _) in cls.FAMILIES.items()]
        cls.build(steady=None, extra_times=[cls.MID - 300], extra=extra, skip=(cls.MID,))

    def test_the_bars_and_the_stat_of_a_range_ending_on_a_midnight_still_being_written_agree(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                window = dict(start=self.MID - DAY, end=self.MID, now=self.MID + 60)
                # S is 20 at both ends; Q is absent at the start and 3 at 23:55.
                self.assertEqual(self.only_value(title, **window), 3)
                found = self.frames(chart, **window)
                self.assertEqual(dict(found["Q"]), {self.MID - DAY: 3.0})
                self.assertEqual(sum(v for points in found.values() for _, v in points), 3)
                # 20 minutes after the midnight is past the 15 the snapshot may stand in for, the end is not known and both are blank.
                late = dict(window, now=self.MID + 20 * 60)
                self.assertEqual(self.frames(title, **late), {})
                self.assertEqual(self.frames(chart, **late), {})


@unittest.skipUnless(docker_usable(), "docker is needed")
class LiveTailTests(LiveTailFixture, unittest.TestCase):
    """The newest complete snapshot is about 10 minutes old."""

    @staticmethod
    def today(newest):
        """The last midnight whose snapshot the bars need. From 00:00 to 08:00 UTC it is the one after M, and without it the bars on both its sides are blank.

        The 5 minutes are for a run just after midnight: from 00:05 the bars need midnight's own snapshot, and NEWEST can still be 23:55."""
        return (newest + 300) // DAY * DAY

    @classmethod
    def setUpClass(cls):
        cls.build(steady=None, live=lambda newest: ([newest, cls.today(newest)], []))

    def test_a_range_ending_now_or_later_reads_the_newest_complete_snapshot_and_one_that_ended_earlier_does_not_borrow_it(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                now = int(time.time())
                # S has 10 a day to M and 5 more by END, and stays there: 45 at NEWEST, 20 at the midnight 2 days before M.
                self.assertEqual(self.only_value(title, start=self.M - 2 * DAY, end=now), 25)
                # Intent: Today, This week and the other quick ranges end after now; the end reads as now, so they have a number.
                self.assertEqual(self.only_value(title, start=self.M - 2 * DAY, end=now + DAY), 25)
                bars = self.frames(chart, start=self.M - 2 * DAY, end=now + DAY)
                self.assertEqual(sum(v for points in bars.values() for _, v in points), 25)
                # Today's bar adds 0 to that sum when today's midnight is after END, so the sum alone would not miss it.
                self.assertEqual([t for t, _ in bars["S"]], list(range(self.M - 2 * DAY, self.today(self.NEWEST) + 1, DAY)))
                self.assertEqual(self.only_value(title, start=self.M - 2 * DAY, end=self.NEWEST + 3600), 25)
                # An end that is past and has no marker of its own is unknown and borrows nothing, not even the marker 5 minutes before it.
                # It is set from END because an hour before NEWEST is itself a midnight, with a marker, at about 01:06 UTC.
                self.assertEqual(self.frames(title, start=self.M - 2 * DAY, end=self.END + 300), {})
                self.assertEqual(self.only_value(title, start=self.M - 2 * DAY, end=self.NEWEST + 100), 25)


@unittest.skipUnless(docker_usable(), "docker is needed")
class LiveTailIncompleteTests(LiveTailFixture, unittest.TestCase):
    """A snapshot of S is being written 5 minutes ago: its series have arrived and its marker has not."""

    @classmethod
    def setUpClass(cls):
        cls.build(steady=None, live=lambda newest: ([newest], [(name, {"project": "S", label: "merged"}, 999, newest + 300) for name, (label, _, _) in TaskPanelGapTests.FAMILIES.items()]))

    def test_a_range_ending_now_is_unavailable_while_the_newest_snapshot_has_no_marker(self):
        for name, (_, title, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=self.M - 2 * DAY, end=int(time.time())), {})

