"""A throwaway VictoriaMetrics for the dashboard tests. Needs docker."""

import json
import re
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path

import leftovers

leftovers.begin()

VMSINGLE = Path(__file__).resolve().parents[3] / "deployments/base/metrics/vmsingle.yaml"


class VictoriaMetrics:
    """A VictoriaMetrics of the version and query limits that run in the cluster.

    add_cleanup is the test's addClassCleanup or addCleanup, flags are more of its
    command-line flags and mounts are (host path, container path) pairs it reads.
    cluster_read_lag keeps the cluster's evaluation of a read stamped near now
    (-search.latencyOffset, 30 seconds earlier by default); without it a read sees
    up to its own time."""

    def __init__(self, add_cleanup, *flags, mounts=(), cluster_read_lag=False):
        settings = VMSINGLE.read_text()
        version = re.search(r"^    tag: (v\S+)$", settings, re.M)[1]
        # Any search setting the cluster sets, -search.latencyOffset included, comes after the
        # fixture's own flags below and so wins over them.
        limits = [f"-{name}={value}" for name, value in re.findall(r'^    (search\.\w+): "?([^"\n]+)"?$', settings, re.M)]
        volumes = [arg for host, inside in mounts for arg in ("-v", f"{host}:{inside}:ro")]
        lag = [] if cluster_read_lag else ["-search.latencyOffset=0s"]
        self.container = subprocess.run(
            ["docker", "run", "-d", "--rm", "-p", "127.0.0.1::8428", *volumes,
             f"victoriametrics/victoria-metrics:{version}",
             "-retentionPeriod=100y", *lag,
             # The cluster's readings arrive as they are made, so nothing there empties the
             # results a refresh reads. Old timestamps written here would.
             "-search.disableAutoCacheReset",
             *flags, *limits],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        # Registered before the port lookup and the wait, so a store that never answers
        # is stopped too.
        add_cleanup(self.stop)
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

    def get(self, path, **parameters):
        """The data of a read: a query's result, or the list a series read returns."""
        url = f"{self.url}{path}?{urllib.parse.urlencode(parameters)}"
        with urllib.request.urlopen(url, timeout=60) as response:
            data = json.load(response)["data"]
        return data["result"] if isinstance(data, dict) else data
