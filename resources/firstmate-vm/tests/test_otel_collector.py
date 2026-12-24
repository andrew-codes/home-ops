"""Runs the deployed Collector config and the Infinitary spend dashboard's queries against real parts.

The real Collector Contrib release that deploy pins (the binary inside the pinned package, checked
against its pinned checksum) runs with the config deploy renders, feeding a VictoriaMetrics of the
version the cluster runs. Infinitary 0.8.20's usage report is posted to it as OTLP/HTTP JSON, in
the shape tests/fixtures/infinitary_usage.py takes from the app's own source.

The intents are HOO-522's provider-spend part: Grafana shows Infinitary's estimated spend and tokens
by provider, model and token type; only the two spend series reach the store, without the person's
email; each batch is counted at most once; and a lost batch shows in the failed-send count. The
dashboard's own queries run against what the store holds, over 30 days and over one year.

Needs docker (skipped without it) and ansible-playbook. The first run downloads the package, and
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
import infinitary_usage as usage  # noqa: E402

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
CACHE = pathlib.Path(tempfile.gettempdir()) / "firstmate-vm-tests"
DAY = 86400
_vmsingle = VMSINGLE.read_text()
CLUSTER_STORE = {
    "points": re.search(r'search\.maxPointsSubqueryPerTimeseries: "(\d+)"', _vmsingle).group(1),
    "memory": re.search(r"limits:\n\s+memory: (\d+)Gi", _vmsingle).group(1) + "g",
}
# The panels that read the home exporter's series (HOO-522 exporter-panels). The provider panels' tests read
# 30 days and a year, and a year of one-minute subqueries is past the store's query memory.
EXPORTER_PANELS = {"Exporter confirmed through", "Exporter lag", "Spend by project", "Spend by Control4 driver", "Project spend, rolling 24 hours"}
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
    if found != VARS["otelcol_deb_sha256"]:
        raise AssertionError(f"the package is {found}, not the pinned {VARS['otelcol_deb_sha256']}")
    # As the test user, so that the unpacked files can be removed without root.
    docker("run", "--rm", "--user", f"{os.getuid()}:{os.getgid()}", "--volume", f"{into}:/work", UBUNTU, "dpkg-deb", "-x", f"/work/{package.name}", "/work/unpacked")
    return into / "unpacked" / "usr" / "bin" / "otelcol-contrib"


def collector_package():
    """The pinned package's path in the shared cache, downloaded once and checked against the pin."""
    CACHE.mkdir(exist_ok=True)
    shared = CACHE / f"otelcol-contrib_{VARS['otelcol_version']}_linux_amd64.deb"
    if not shared.exists():
        url = VARS["otelcol_deb_url"].replace("{{ otelcol_version }}", VARS["otelcol_version"])
        with urllib.request.urlopen(url, timeout=300) as answer:
            partial = CACHE / f"{shared.name}.{uuid.uuid4().hex}"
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
        env={"PATH": os.environ["PATH"], "ANSIBLE_HOME": str(into / "ansible-home"), "ANSIBLE_LOCAL_TEMP": str(into / "ansible-tmp")},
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


@unittest.skipUnless(docker_usable() and ANSIBLE, "docker and ansible-playbook are needed")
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
            if title in EXPORTER_PANELS | TASK_PANELS:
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


@unittest.skipUnless(docker_usable() and ANSIBLE, "docker and ansible-playbook are needed")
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


# The tag names the platform: the pinned package is amd64, and an arm64 image under the old tag would be reused.
GUEST_IMAGE = "firstmate-vm-tests-ansible:ubuntu-24.04-amd64"


@unittest.skipUnless(docker_usable(), "docker is needed")
class PackageInstallInGuestTests(unittest.TestCase):
    """HOO-522 provider-spend: deploy's task file installs the real pinned package in a disposable Ubuntu guest.

    The task tests in test_deploy.py that run apt and dpkg for real are skipped on a developer's machine;
    this starts the container they run in. The guest has no systemd, so the service's own start is a
    stand-in; the pinned package, its conffile handling and its binary are the real ones."""

    def test_the_pinned_package_installs_over_the_config_and_a_newer_one_that_rejects_it_is_stopped(self):
        # The pinned package is amd64, which dpkg refuses in an arm64 guest, the default on Apple silicon.
        if docker("image", "inspect", GUEST_IMAGE, check=False).returncode != 0:
            docker(
                "build", "--platform", "linux/amd64", "--tag", GUEST_IMAGE, "-",
                timeout=900,
                stdin=f"FROM {UBUNTU}\nRUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "
                "ansible-core python3-apt ca-certificates && rm -rf /var/lib/apt/lists/*\n",
            )
        with tempfile.TemporaryDirectory(prefix="otelcol-guest-") as folder:
            package = pathlib.Path(folder) / f"otelcol-contrib_{VARS['otelcol_version']}_linux_amd64.deb"
            shutil.copyfile(collector_package(), package)
            done = docker(
                "run", "--rm", "--platform", "linux/amd64", "--volume", f"{ROOT}:/repo:ro", "--volume", f"{folder}:/pkg:ro",
                "--env", "FIRSTMATE_TEST_GUEST=1", "--env", "PYTHONDONTWRITEBYTECODE=1", "--env", f"FIRSTMATE_TEST_DEB=file:///pkg/{package.name}",
                "--workdir", "/repo/resources/firstmate-vm", GUEST_IMAGE,
                "python3", "-m", "unittest", "tests.test_deploy.OtelCollectorPackageGuestTests", "-v",
                check=False, timeout=900,
            )
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertNotIn("skipped", done.stderr.split("Ran ")[-1], done.stderr)


@unittest.skipUnless(docker_usable() and ANSIBLE, "docker and ansible-playbook are needed")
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
            if panel["title"] in EXPORTER_PANELS | TASK_PANELS:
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

    def frames(self, title, start=None, end=None, expr=None, max_points=None):
        """The saved target sent as Grafana sends it for a range, as {legend: [(unix second, value)]}.
        The browser fills $__from and $__to (milliseconds) into the query text; the query API does not, so this does."""
        panel = self.panel(title)
        (target,) = panel["targets"]
        start, end = start or self.END - 7 * DAY, end or self.END
        instant = bool(target.get("instant"))
        max_points = max_points or panel.get("maxDataPoints", 1000)
        query = {
            "refId": target["refId"], "datasource": self.resolved(target["datasource"]), "expr": (expr or target["expr"]).replace("$__from", str(start * 1000)).replace("$__to", str(end * 1000)),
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
            # What the exporter sends today: Control4 spend under driver unattributed.
            (dict(cod, driver="unattributed", bucket_kind="regular"), 1.25, end - 3600),
            # The same minute holds a regular and a late bucket; both count.
            (dict(cod, driver="unattributed", bucket_kind="late"), 0.25, end - 3600),
            # What the driver rows show once the tags view exists (INA-22): named drivers, one shared row.
            (dict(cod, driver="steam", bucket_kind="regular"), 2.0, end - 7200),
            (dict(cod, driver="playstation", bucket_kind="regular"), 2.2, end - 7200),
            (dict(cod, driver="shared", bucket_kind="regular"), 0.5, end - 5400),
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
        cls.stack.start_grafana()
        # Older samples become searchable a little after newer ones, and the replay doubles the raw total.
        raw = 2 * sum(value for _, value, _ in cls.samples)
        cls.stack.wait_for(
            lambda: [round(v, 6) for v in cls.stack.query("sum(sum_over_time(infinitary_attributed_cost_usd[400d]))", end).values()] == [round(raw, 6)]
            and cls.stack.query("count(infinitary_cost_export_confirmed_through_seconds)", end) != {},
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
        self.approx(self.last("Spend by project"), {"COD": 1.25 + 0.25 + 2.0 + 2.2 + 0.5 + 4.0 + 0.5, "HOO": 3.0, "firstmate": 1.4, "unattributed": 0.7})

    def test_spend_by_driver_adds_up_to_the_control4_project_with_shared_and_unattributed_apart(self):
        found = self.last("Spend by Control4 driver")
        self.approx(found, {"unattributed": 1.5, "steam": 2.0 + 4.0 + 0.5, "playstation": 2.2, "shared": 0.5})
        self.assertAlmostEqual(sum(found.values()), self.last("Spend by project")["COD"])

    def test_a_dashboard_range_longer_than_7_days_changes_neither_bar_total(self):
        for start in (self.END - 30 * DAY, self.END - 365 * DAY):
            with self.subTest(days=(self.END - start) // DAY):
                self.assertEqual(self.last("Spend by project", start=start), self.last("Spend by project"))
                self.assertEqual(self.last("Spend by Control4 driver", start=start), self.last("Spend by Control4 driver"))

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


@unittest.skipUnless(docker_usable(), "docker is needed")
class TaskPanelsTests(GrafanaPanelReads, unittest.TestCase):
    """The Tasks and pull requests row: Infinitary tasks completed and pull requests merged, from the running totals the home exporter sends.

    The samples are the exporter's wire shape: infinitary_tasks_closed_total{project, reason} and
    infinitary_changes_merged_total{project, kind}, one running total a day from 400 days back (the history it
    backfills), sent twice (a resend leaves two copies in the store). The totals are not counters: deleting a task
    lowers one, which a counter-reset reading (increase) would count as a whole new total. Two projects start inside
    the range, one with a first count and no 0 before it (history already written) and one with a 0 five minutes
    before its first count (what the exporter now sends). The store runs with the cluster's point and memory limits
    and query cache."""

    # The last sample must fall hours after a UTC midnight, or the burst below would sit on the day boundary.
    END = int(time.time()) // 60 * 60 - 3600
    END -= 2 * 3600 if END % DAY < 3600 else 0
    DIP_DAYS_AGO = 10
    # Tasks and pull requests COD closed in the hours since the last midnight, on top of the day's usual.
    BURST = 4
    TASKS_NOT_COUNTED = [("HOO", "superseded", 5), ("HOO", "cancelled", 7)]
    COD_REASONS = ["answered", "released", "finished", "landed", "settled"]
    # The exporter sent nothing for these days (a pause longer than the panels' one-day look-back); the totals resume where they would have been.
    PAUSE = range(51, 60)

    @staticmethod
    def total(days_ago, per_day, dip=0):
        """The running total `days_ago` days before END: per_day more each day, and `dip` fewer once the deletion DIP_DAYS_AGO ago has happened."""
        return per_day * (400 - days_ago) - (dip if days_ago < TaskPanelsTests.DIP_DAYS_AGO else 0)

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack(collector=False, cluster_store=True)
        cls.addClassCleanup(cls.stack.close)
        end = cls.END
        tasks = [
            # Counted: HOO merged 2 a day with 3 tasks deleted on the dip day; COD 1 a day for each of five reasons.
            ({"project": "HOO", "reason": "merged"}, 2, 3, False),
            *[({"project": "COD", "reason": reason}, 1, 0, reason == "answered") for reason in cls.COD_REASONS],
            # Not counted: superseded and a dropped reason.
            *[({"project": project, "reason": reason}, rate, 0, False) for project, reason, rate in cls.TASKS_NOT_COUNTED],
        ]
        changes = [
            ({"project": "HOO", "kind": "merged"}, 1, 2, False),
            ({"project": "COD", "kind": "merged"}, 1, 1, True),
            # Not counted: a local merge and a closed pull request.
            ({"project": "HOO", "kind": "landed"}, 3, 0, False),
            ({"project": "HOO", "kind": "closed"}, 4, 0, False),
        ]
        # Projects that start inside the range: LATE's first sample is its count, with no 0 before it; NOON's count follows a 0 five minutes earlier.
        late = [(5, 20), (4, 20), (3, 20), (2, 22), (1, 22), (0, 22)]
        noon = [(3, 7), (2, 7), (1, 7), (0, 7)]
        late_prs = [(4, 10), (3, 10), (2, 10), (1, 12), (0, 12)]
        noon_prs = [(2, 3), (1, 3), (0, 3)]
        counts = {}
        for name, group, starters in (
            ("infinitary_tasks_closed_total", tasks, [({"project": "LATE", "reason": "merged"}, late, False), ({"project": "NOON", "reason": "settled"}, noon, True)]),
            ("infinitary_changes_merged_total", changes, [({"project": "LATE", "kind": "merged"}, late_prs, False), ({"project": "NOON", "kind": "merged"}, noon_prs, True)]),
        ):
            samples = [
                (labels, cls.total(n, per_day, dip) + (cls.BURST if burst and n == 0 else 0), end - n * DAY)
                for labels, per_day, dip, burst in group
                for n in range(400, -1, -1)
                if n not in cls.PAUSE
            ]
            for labels, points, zero_first in starters:
                if zero_first:
                    samples.append((labels, 0, end - points[0][0] * DAY - 300))
                samples += [(labels, value, end - n * DAY) for n, value in points]
            cls.stack.import_samples(samples, name)
            cls.stack.import_samples(samples, name)
            counts[name] = 2 * len(samples)
        cls.stack.start_grafana()
        # Older partitions become searchable after newer ones, and a long query read before then caches a short answer.
        cls.stack.wait_for(
            lambda: all(cls.stack.query(f"sum(count_over_time({name}[402d]))", end) == {(): float(count)} for name, count in counts.items()),
            "every sample of both totals to be readable",
            seconds=120,
        )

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
        # Superseded and cancelled add nothing; LATE and NOON add their first counts although neither has a baseline.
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

    def bars(self, title, span, expr=None):
        return self.frames(title, start=self.END - span * DAY, expr=expr)

    def covered(self, at):
        """Whether the fixture has a sample in the day up to `at`: the fixture's own sample times, not the dashboard's query."""
        return any(at - DAY < self.END - n * DAY <= at for n in range(0, 401) if n not in self.PAUSE)

    def expected_steps(self, span):
        """The UTC-midnight steps of a range whose bar has a sample at both its ends. A bar is cut at the range's start and end."""
        start, end = self.END - span * DAY, self.END
        return [
            step for step in range(start // DAY * DAY, end // DAY * DAY + 1, DAY)
            if self.covered(max(step, start)) and self.covered(min(step + DAY, end))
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
        # The pause is 9 days with no sample; the steps whose start or end has no sample in the day before are missing, and every bar kept is one whole day.
        for title, whole_day in (("Tasks completed per day", {"COD": {5.0}, "HOO": {2.0, -1.0}}), ("Pull requests merged per day", {"HOO": {1.0, -1.0}, "COD": {0.0, 1.0}})):
            with self.subTest(panel=title):
                found = self.bars(title, 365)
                for project, allowed in whole_day.items():
                    interior = found[project][1:-1]
                    self.assertTrue(set(v for _, v in interior) <= allowed, (project, sorted(set(v for _, v in interior))))
                    # Nine consecutive days with no sample leave ten bars without a sample in the day before both ends.
                    every_step = set(range((self.END - 365 * DAY) // DAY * DAY, self.END // DAY * DAY + 1, DAY))
                    self.assertEqual(len(every_step - {t for t, _ in found[project]}), len(self.PAUSE) + 1)

    def test_a_stat_whose_start_or_end_falls_in_the_pause_is_unavailable_not_zero(self):
        in_pause = self.END - 55 * DAY
        for title in ("Tasks completed", "Pull requests merged"):
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=in_pause), {})
                self.assertEqual(self.frames(title, start=self.END - 100 * DAY, end=in_pause), {})
                # Outside the pause the same panel has a number again.
                self.assertTrue(self.frames(title, start=self.END - 30 * DAY))

    def test_a_range_that_starts_before_the_record_counts_from_zero(self):
        # 420 days back is before the first total, 400 days back; the end totals are all of the record.
        everything_tasks = 2 * 400 - 3 + len(self.COD_REASONS) * 400 + self.BURST + 22 + 7
        everything_prs = 400 - 2 + 400 - 1 + self.BURST + 12 + 3
        self.assertEqual(self.stat("Tasks completed", 420), everything_tasks)
        self.assertEqual(self.stat("Pull requests merged", 420), everything_prs)

    def test_a_series_new_inside_the_range_has_its_first_count_in_its_bars(self):
        late = self.bars("Tasks completed per day", 30)["LATE"]
        noon = self.bars("Tasks completed per day", 30)["NOON"]
        self.assertEqual(sum(v for _, v in late), 22)
        self.assertEqual(sum(v for _, v in noon), 7)
        merged = self.bars("Pull requests merged per day", 30)
        self.assertEqual(sum(v for _, v in merged["LATE"]), 12)
        self.assertEqual(sum(v for _, v in merged["NOON"]), 3)

    def test_a_days_bar_is_that_days_change_so_the_dip_day_is_negative_and_an_untouched_day_reads_zero(self):
        # The first and last bars are the range's edges; every bar between is a whole UTC day with one sample.
        def whole_days(found, project):
            return [v for _, v in found[project][1:-1]]

        for span in (30,):
            with self.subTest(days=span):
                tasks = self.bars("Tasks completed per day", span)
                self.assertEqual(set(whole_days(tasks, "COD")), {float(len(self.COD_REASONS))})
                self.assertEqual(sorted(set(whole_days(tasks, "HOO"))), [-1.0, 2.0])
                self.assertEqual(whole_days(tasks, "HOO").count(-1.0), 1)
                merged = self.bars("Pull requests merged per day", span)
                self.assertEqual(sorted(set(whole_days(merged, "HOO"))), [-1.0, 1.0])
                self.assertEqual(sorted(set(whole_days(merged, "COD"))), [0.0, 1.0])

    def saved(self, title):
        return self.panel(title)["targets"][0]["expr"]

    @staticmethod
    def selector(expr):
        return re.match(r"WITH \(sel = (.*?), hi =", expr).group(1)

    def test_the_tail_after_the_last_midnight_is_drawn_and_a_midnight_to_midnight_query_misses_it(self):
        # What the first version drew: delta over each day's step, which stops at the last midnight.
        for title, stat in (("Tasks completed per day", "Tasks completed"), ("Pull requests merged per day", "Pull requests merged")):
            with self.subTest(panel=title):
                selector = self.selector(self.saved(title))
                broken = sum(v for points in self.bars(title, 30, expr=f"sum by (project) (delta({selector}[1d]))").values() for _, v in points)
                self.assertNotEqual(broken, self.stat(stat, 30))

    def test_each_stat_fails_when_it_reads_the_totals_as_counters_or_with_delta_and_misses_a_first_count(self):
        # increase() reads the drop after a deleted task as a counter reset; delta() over the range starts from a series' first sample, so LATE's 20 is lost.
        for title, expected in (("Tasks completed", self.tasks_expected), ("Pull requests merged", self.prs_expected)):
            selector = self.selector(self.saved(title))
            for function in ("increase", "delta"):
                with self.subTest(panel=title, function=function):
                    broken = self.only_value(title, start=self.END - 30 * DAY, expr=f"sum({function}({selector}[30d]))")
                    self.assertNotEqual(broken, expected(30))

    def test_each_target_counts_only_its_own_reasons_and_kinds(self):
        # The saved target with one counted reason dropped, or an uncounted one admitted, no longer gives the fixture's worked-out count.
        wrong = {
            "Tasks completed": [("answered|finished|merged", "answered|merged"), ('{reason=~"answered|finished|merged|landed|released|settled"}', "")],
            "Pull requests merged": [('{kind="merged"}', ""), ('kind="merged"', 'kind=~"merged|landed"')],
        }
        for title, mutations in wrong.items():
            expected = self.tasks_expected(30) if title == "Tasks completed" else self.prs_expected(30)
            for old, new in mutations:
                with self.subTest(panel=title, mutation=new):
                    saved = self.saved(title)
                    self.assertIn(old, saved)
                    self.assertNotEqual(self.only_value(title, start=self.END - 30 * DAY, expr=saved.replace(old, new)), expected)
                    self.assertEqual(self.stat(title, 30), expected)


@unittest.skipUnless(docker_usable(), "docker is needed")
class TaskPanelGapTests(GrafanaPanelReads, unittest.TestCase):
    """The Tasks and pull requests row where the exporter's totals have holes: what a stat or a bar shows when it cannot know.

    Every total is written at a UTC midnight (the shape of the exporter's daily history), so a day's step lines up with its
    samples and one missing day is exactly one missing sample. The ranges end 6 hours after the last midnight, M.
    Each family has five projects: S steady, G (a total of 20 on the Monday before a Tuesday with no sample and 21 on the
    Wednesday), E and N (E sent nothing for four days, and when it resumed N, new, had a 0 from the pause's last attempt,
    just before the first midnight, that E has no sample near), and OLD (older history, in the store but ended long ago)."""

    M = (int(time.time()) - 8 * 3600) // DAY * DAY
    END = M + 6 * 3600
    FAMILIES = {
        "Tasks completed": ("infinitary_tasks_closed_total", "reason", "Tasks completed per day"),
        "Pull requests merged": ("infinitary_changes_merged_total", "kind", "Pull requests merged per day"),
    }

    @classmethod
    def setUpClass(cls):
        cls.stack = Stack(collector=False, cluster_store=True)
        cls.addClassCleanup(cls.stack.close)
        m, counts = cls.M, {}
        for name, label, _ in cls.FAMILIES.values():
            def at(n, extra=0):
                return m - n * DAY + extra
            series = {
                "S": [(10 * (100 - n), at(n)) for n in range(100, -1, -1)],
                "G": [(20 if n >= 41 else 21, at(n)) for n in range(100, -1, -1) if n != 40],
                # E: sent every midnight, nothing from 59 to 56 days back, then 3 minutes after the midnight 55 days back.
                "E": [(5 * (100 - n), at(n)) for n in range(100, 59, -1)] + [(5 * 45, at(55, 180))] + [(5 * (100 - n), at(n)) for n in range(54, -1, -1)],
                # N: a 0 two minutes before that midnight, then its first count and a count at every midnight.
                "N": [(0, at(55, -120)), (3, at(55, 180))] + [(3, at(n)) for n in range(54, -1, -1)],
                "OLD": [(520 - n + 1, at(n)) for n in range(520, 479, -1)],
            }
            samples = [({"project": project, label: "merged"}, value, when) for project, points in series.items() for value, when in points]
            cls.stack.import_samples(samples, name)
            counts[name] = len(samples)
        cls.stack.start_grafana()
        cls.stack.wait_for(
            lambda: all(cls.stack.query(f"sum(count_over_time({name}[800d]))", cls.END) == {(): float(count)} for name, count in counts.items()),
            "every sample of both totals to be readable",
            seconds=120,
        )

    def saved(self, title):
        return self.panel(title)["targets"][0]["expr"]

    def stat(self, title, start, end=None):
        return self.frames(title, start=start, end=end)

    def test_a_stat_over_a_day_with_no_sample_counts_the_change_a_bar_cannot_place(self):
        # From 50 days back: S 10 a day, E 5 a day, G one more (20 to 21, with no sample between), N its 3 at the start.
        # The two blank days (below) take their 10 and 5 with them, and G's one is in neither of them.
        for title, (_, _, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                start = self.END - 50 * DAY
                self.assertEqual(next(iter(self.last(title, start=start).values())), 10 * 50 + 5 * 50 + 1)
                bars = self.frames(chart, start=start)
                self.assertEqual(sum(v for points in bars.values() for _, v in points), 10 * 48 + 5 * 48)

    def test_the_two_days_around_a_day_with_no_sample_are_blank_in_every_chart(self):
        # Monday's bar ends on Tuesday's midnight, where the Monday sample is a day old; Tuesday's bar starts there.
        for title, (_, _, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                found = self.frames(chart, start=self.END - 50 * DAY)
                steps = set(range((self.END - 50 * DAY) // DAY * DAY, self.M + DAY, DAY))
                self.assertEqual(steps - {t for t, _ in found["S"]}, {self.M - 41 * DAY, self.M - 40 * DAY})

    def test_a_lone_new_series_at_a_range_end_does_not_make_the_totals_look_complete(self):
        # At the midnight 55 days back only N has a sample in the day before, but E has them just after: the start cannot be known. The mirror is the range end.
        for title in self.FAMILIES:
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=self.M - 55 * DAY), {})
                self.assertEqual(self.frames(title, start=self.M - 70 * DAY, end=self.M - 55 * DAY), {})
                # The next midnight has E's sample, so a range from there reads.
                self.assertEqual(next(iter(self.last(title, start=self.M - 54 * DAY).values())), 10 * 54 + 5 * 54 + 1)

    def test_a_start_inside_an_outage_older_than_a_lookup_window_is_unavailable_but_one_before_the_record_counts_from_zero(self):
        for title in self.FAMILIES:
            with self.subTest(panel=title):
                self.assertEqual(self.frames(title, start=self.END - 450 * DAY), {})
                # Before OLD's first total, 520 days back: everything fresh at the end (OLD stopped 480 days back).
                self.assertEqual(next(iter(self.last(title, start=self.END - 560 * DAY).values())), 1000 + 21 + 500 + 3)

    def test_a_chart_over_the_whole_two_years_the_store_keeps_still_has_a_bar_for_each_day(self):
        for title, (_, _, chart) in self.FAMILIES.items():
            with self.subTest(panel=title):
                # 41 totals, so 41 bars: one for the day before the first total (from 0), none after the last.
                times = [t for t, _ in self.frames(chart, start=self.END - 730 * DAY)["OLD"]]
                self.assertEqual(len(times), 41)
                self.assertEqual(set(b - a for a, b in zip(times, times[1:])), {DAY})
                # A panel that allowed 50 points would have Grafana draw weeks, which the day-long bars would then skip.
                widened = [t for t, _ in self.frames(chart, start=self.END - 730 * DAY, max_points=50)["OLD"]]
                self.assertNotEqual(set(b - a for a, b in zip(widened, widened[1:])), {DAY})

    def test_each_defence_fails_when_taken_out_of_the_saved_target(self):
        # Each mutation is the saved expression with one thing undone; the case it guards then reads a number or a bar it must not.
        for title, (_, _, chart) in self.FAMILIES.items():
            stat, bars = self.saved(title), self.saved(chart)
            with self.subTest(panel=title, defence="a window wider than the retention"):
                broken = stat.replace("sel[800d]", "sel[400d]")
                self.assertNotEqual(broken, stat)
                self.assertEqual(self.frames(title, start=self.END - 450 * DAY), {})
                self.assertTrue(self.frames(title, start=self.END - 450 * DAY, expr=broken))
            with self.subTest(panel=title, defence="the later samples of a series"):
                broken = stat.split(" and on() absent(")[0]
                self.assertNotEqual(broken, stat)
                self.assertTrue(self.frames(title, start=self.M - 55 * DAY, expr=broken))
            with self.subTest(panel=chart, defence="a day's freshness"):
                broken = bars.replace("[1d]", "[25h]")
                self.assertNotEqual(broken, bars)
                found = self.frames(chart, start=self.END - 50 * DAY, expr=broken)
                self.assertIn(self.M - 40 * DAY, {t for t, _ in found["S"]})
            with self.subTest(panel=chart, defence="the later samples of a series"):
                broken = bars.split(" and on() absent(")[0]
                self.assertNotEqual(broken, bars)
                # The bar for the day before the midnight 55 days back ends where only N has a sample.
                lone = self.M - 56 * DAY
                self.assertIn(lone, {t for t, _ in self.frames(chart, start=self.M - 58 * DAY, end=self.M - 52 * DAY, expr=broken)["S"]})
                self.assertNotIn(lone, {t for t, _ in self.frames(chart, start=self.M - 58 * DAY, end=self.M - 52 * DAY)["S"]})
