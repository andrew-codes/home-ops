"""Unit tests for src/deploy/files/pve-host-network.py. Run with `python3 -m unittest discover -s tests` from apps/pve.

`ip` is a stand-in on PATH that prints a recorded `ip -j -4 addr show` answer, so
the script runs for real without a Proxmox host and writes into a temp directory.
"""

import importlib.util
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

SCRIPT = (
    pathlib.Path(__file__).resolve().parent.parent
    / "src"
    / "deploy"
    / "files"
    / "pve-host-network.py"
)
spec = importlib.util.spec_from_file_location("pve_host_network", SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

IP_ANSWER = json.dumps(
    [
        {
            "ifname": "vmbr0",
            "addr_info": [
                {"family": "inet", "local": "192.0.2.50", "scope": "global"},
            ],
        }
    ]
)

IP_STUB = """#!/bin/sh
cat "$IP_ANSWER_FILE"
"""


class RenderTests(unittest.TestCase):
    def test_hosts_resolves_the_node_name_to_the_dhcp_address(self):
        hosts = module.render_hosts("192.0.2.50", "pve-next", "example.org")
        self.assertIn("192.0.2.50 pve-next.example.org pve-next\n", hosts)
        self.assertIn("127.0.0.1 localhost.localdomain localhost\n", hosts)
        self.assertNotIn("127.0.1.1", hosts)

    def test_hosts_uses_the_short_name_when_the_hostname_is_a_fqdn(self):
        hosts = module.render_hosts("192.0.2.50", "pve-next.example.org", "example.org")
        self.assertIn("192.0.2.50 pve-next.example.org pve-next\n", hosts)

    def test_resolv_lists_the_two_resolvers_in_order(self):
        resolv = module.render_resolv(["1.1.1.1", "8.8.8.8"], "example.org")
        self.assertEqual(
            resolv.splitlines()[1:],
            ["search example.org", "nameserver 1.1.1.1", "nameserver 8.8.8.8"],
        )

    def test_bridge_address_reads_the_global_ipv4_address(self):
        self.assertEqual(module.bridge_address(IP_ANSWER), "192.0.2.50")

    def test_bridge_address_is_none_without_an_address(self):
        self.assertIsNone(module.bridge_address("[]"))
        self.assertIsNone(module.bridge_address(""))
        link_local = json.dumps(
            [{"addr_info": [{"family": "inet", "local": "169.254.1.1", "scope": "link"}]}]
        )
        self.assertIsNone(module.bridge_address(link_local))


class RefreshTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        root = pathlib.Path(self.dir.name)
        bin_dir = root / "bin"
        bin_dir.mkdir()
        ip = bin_dir / "ip"
        ip.write_text(IP_STUB)
        ip.chmod(ip.stat().st_mode | stat.S_IXUSR)
        self.answer = root / "answer.json"
        self.answer.write_text(IP_ANSWER)
        self.hosts = root / "hosts"
        self.resolv = root / "resolv.conf"
        self.env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}", IP_ANSWER_FILE=str(self.answer))

    def run_refresh(self):
        return subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "refresh",
                "--bridge",
                "vmbr0",
                "--domain",
                "example.org",
                "--nameserver",
                "1.1.1.1",
                "--nameserver",
                "8.8.8.8",
                "--hosts-file",
                str(self.hosts),
                "--resolv-file",
                str(self.resolv),
                "--no-certificates",
            ],
            env=self.env,
            capture_output=True,
            text=True,
        )

    def test_writes_both_files_then_reports_unchanged(self):
        first = self.run_refresh()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(first.stdout.strip(), "changed")
        self.assertIn("192.0.2.50", self.hosts.read_text())
        self.assertIn("nameserver 8.8.8.8", self.resolv.read_text())

        second = self.run_refresh()
        self.assertEqual(second.stdout.strip(), "unchanged")

    def test_follows_a_new_lease(self):
        self.run_refresh()
        self.answer.write_text(IP_ANSWER.replace("192.0.2.50", "192.0.2.77"))
        result = self.run_refresh()
        self.assertEqual(result.stdout.strip(), "changed")
        self.assertIn("192.0.2.77", self.hosts.read_text())
        self.assertNotIn("192.0.2.50", self.hosts.read_text())

    def test_fails_without_touching_files_when_the_bridge_has_no_address(self):
        self.answer.write_text("[]")
        result = self.run_refresh()
        self.assertEqual(result.returncode, 1)
        self.assertFalse(self.hosts.exists())
        self.assertFalse(self.resolv.exists())


if __name__ == "__main__":
    unittest.main()
