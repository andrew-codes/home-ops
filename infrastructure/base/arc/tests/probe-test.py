#!/usr/bin/env python3
"""Exercise the CI probe against real sockets in an isolated network namespace."""

import http.server
import pathlib
import socket
import subprocess
import threading
import unittest

PROBE = pathlib.Path(__file__).resolve().parents[1] / "probe.py"


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args):
        pass


class ProbeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def run_probe(self, *forwards):
        return subprocess.run(
            [
                "python3", str(PROBE), "--home", "127.0.0.1/32",
                "--router", "127.0.0.1", "--github-url",
                f"http://127.0.0.1:{self.server.server_port}/",
                *forwards,
            ],
            capture_output=True, text=True, timeout=20, check=False,
        )

    def test_closed_ports_are_not_router_proof_and_open_forward_fails(self):
        closed = self.run_probe("--forward", "none")
        self.assertNotEqual(closed.returncode, 0)
        self.assertIn("Refusals alone cannot distinguish a router deny", closed.stderr)
        self.assertIn(f"Reachable: http://127.0.0.1:{self.server.server_port}/", closed.stdout)
        opened = self.run_probe("--forward", f"tcp/{self.server.server_port}")
        self.assertNotEqual(opened.returncode, 0)
        self.assertIn(f"not refused: 127.0.0.1 tcp/{self.server.server_port}", opened.stderr)

    def test_udp_timeout_does_not_count_as_refusal(self):
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as server:
            server.bind(("127.0.0.1", 0))
            result = self.run_probe("--forward", f"udp/{server.getsockname()[1]}")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not refused: 127.0.0.1 udp/", result.stderr)

    def test_missing_or_invalid_forward_list_fails(self):
        result = self.run_probe("--forward", "none", "--forward", "tcp/443")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("none cannot be combined", result.stderr)


if __name__ == "__main__":
    unittest.main()
