import importlib.util
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock

import leftovers

leftovers.begin()

SCRIPT = (
    pathlib.Path(__file__).resolve().parent.parent
    / "src/observability/files/tailscale-textfile-metrics.py"
)
spec = importlib.util.spec_from_file_location("textfile_metrics", SCRIPT)
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)

STATUS = {
    "BackendState": "Running",
    "Peer": {
        "nodekey:a": {
            "DNSName": "phone.tail1234.ts.net.",
            "OS": "iOS",
            "Online": True,
            "Active": True,
            "Relay": "ord",
            "CurAddr": "",
            "RxBytes": 10,
            "TxBytes": 20,
            "LastHandshake": "0001-01-01T00:00:00Z",
        },
        "nodekey:b": {
            "DNSName": "laptop.tail1234.ts.net.",
            "OS": "macOS",
            "Online": True,
            "Active": True,
            "Relay": "ord",
            "CurAddr": "10.2.146.195:41641",
            "RxBytes": 1,
            "TxBytes": 2,
            "LastHandshake": "2026-11-29T21:00:00Z",
        },
        "nodekey:c": {
            "HostName": "old",
            "OS": "linux",
            "Online": False,
            "Relay": "",
            "CurAddr": "",
        },
        "nodekey:d": {
            "DNSName": "quiet.tail1234.ts.net.",
            "OS": "linux",
            "Online": True,
            "Active": False,
            "Relay": "dfw",
            "CurAddr": "",
        },
    },
}


class PeerPath(unittest.TestCase):
    def test_paths(self):
        peers = STATUS["Peer"]
        self.assertEqual(metrics.peer_path(peers["nodekey:a"]), "derp")
        self.assertEqual(metrics.peer_path(peers["nodekey:b"]), "direct")
        self.assertEqual(metrics.peer_path(peers["nodekey:c"]), "offline")
        self.assertEqual(metrics.peer_path(peers["nodekey:d"]), "idle")


class StatusMetrics(unittest.TestCase):
    def setUp(self):
        self.text = "\n".join(metrics.status_metrics(STATUS))

    def test_backend(self):
        self.assertIn("tailscale_backend_running 1", self.text)
        stopped = "\n".join(metrics.status_metrics({"BackendState": "Stopped"}))
        self.assertIn("tailscale_backend_running 0", stopped)

    def test_peer_path_series(self):
        self.assertIn(
            'tailscale_peer_path{peer="phone",os="iOS",path="derp",derp_region="ord"} 1', self.text
        )
        self.assertIn(
            'tailscale_peer_path{peer="laptop",os="macOS",path="direct",derp_region="ord"} 1',
            self.text,
        )
        self.assertIn(
            'tailscale_peer_path{peer="old",os="linux",path="offline",derp_region="none"} 1',
            self.text,
        )

    def test_online_and_bytes(self):
        self.assertIn('tailscale_peer_online{peer="old",os="linux"} 0', self.text)
        self.assertIn('tailscale_peer_rx_bytes_total{peer="phone",os="iOS"} 10', self.text)
        self.assertIn('tailscale_peer_tx_bytes_total{peer="phone",os="iOS"} 20', self.text)

    def test_handshake(self):
        self.assertIn('tailscale_peer_last_handshake_timestamp_seconds{peer="phone",os="iOS"} 0', self.text)
        self.assertNotIn(
            'tailscale_peer_last_handshake_timestamp_seconds{peer="laptop",os="macOS"} 0', self.text
        )

    def test_no_peers(self):
        text = "\n".join(metrics.status_metrics({"BackendState": "Running", "Peer": None}))
        self.assertNotIn("tailscale_peer_path{", text)


class JournalMetrics(unittest.TestCase):
    def test_counts(self):
        journal = "\n".join(
            [
                "peerapi: handleDNS fwd error: waiting for response or error from [10.2.0.130:53]: context canceled",
                "peerapi: handleDNS fwd error: waiting for response or error from [10.2.0.130:53]: context canceled",
                "magicsock: derp-16 does not know about peer [SphnB], removing route",
                "magicsock: disco: node [SphnB] now using 69.109.99.203:4531",
                "dns: resolver: forward: forwarder.send(\"10.2.0.130:53\"): successfully retried via TCP",
            ]
        )
        text = "\n".join(metrics.journal_metrics(journal))
        self.assertIn("tailscale_dns_forward_errors_5m 2", text)
        self.assertIn("tailscale_derp_route_removals_5m 1", text)

    def test_empty(self):
        text = "\n".join(metrics.journal_metrics(""))
        self.assertIn("tailscale_dns_forward_errors_5m 0", text)
        self.assertIn("tailscale_derp_route_removals_5m 0", text)


class DaemonDown(unittest.TestCase):
    def test_down_reports_not_running_and_drops_stale_metrics(self):
        with tempfile.TemporaryDirectory() as directory:
            stale = os.path.join(directory, "tailscaled.prom")
            with open(stale, "w") as handle:
                handle.write("tailscaled_old 1\n")
            with mock.patch.object(
                metrics, "run", side_effect=subprocess.CalledProcessError(1, "tailscale")
            ):
                code = metrics.main(directory)
            with open(os.path.join(directory, "tailscale-exitnode.prom")) as handle:
                text = handle.read()
            self.assertEqual(code, 1)
            self.assertIn("\ntailscale_backend_running 0\n", "\n" + text)
            self.assertIn('tailscale_textfile_source_ok{source="status"} 0', text)
            self.assertFalse(os.path.exists(stale))


class Labels(unittest.TestCase):
    def test_escaping(self):
        self.assertEqual(metrics.labels(peer='a"b\\c'), '{peer="a\\"b\\\\c"}')


if __name__ == "__main__":
    unittest.main()
