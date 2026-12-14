"""Tests for the storage bridge: files/pve-storage-nic.py and the storage-* task files.

The helper reads a fake /sys/class/net tree and saved `ip -j` answers, so it runs for real
with no Proxmox host. The task files run with ansible-playbook on localhost against the
same fake tree, with `ip`, `ifup` and `ifreload` as stand-ins on PATH that record every
call. They check that the bridge is written only when told to, that the playbook refuses
a port that is not free, and that the link check waits for the cable.
Needs `ansible-playbook` for the task tests (skipped without it). Run with
`python3 -m unittest discover -s tests` from apps/pve.
"""

import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"
HELPER = DEPLOY / "files" / "pve-storage-nic.py"
ANSIBLE = shutil.which("ansible-playbook")

spec = importlib.util.spec_from_file_location("pve_storage_nic", HELPER)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

STUB = f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
name = os.path.basename(sys.argv[0])
with open(os.environ["STUB_CALLS"], "a") as log:
    log.write(json.dumps([name] + argv) + "\\n")
answers = json.load(open(os.environ["STUB_ANSWERS"]))
answer = answers.get(" ".join([name] + argv)) or answers.get(name) or {{}}
sys.stdout.write(answer.get("stdout", ""))
sys.exit(answer.get("rc", 0))
"""

MANAGEMENT = "enp2s0"
SPARE = "enp5s0"


def addr(name, *addresses):
    return {
        "ifname": name,
        "addr_info": [
            {"family": "inet", "local": a.split("/")[0], "prefixlen": int(a.split("/")[1])}
            for a in addresses
        ],
    }


class FakeNet:
    """A /sys/class/net tree: two physical ports, vmbr0 over the first, the spare one free."""

    def __init__(self, root):
        self.root = pathlib.Path(root)
        self.net = self.root / "net"
        self.net.mkdir(parents=True)
        self.interfaces = self.root / "interfaces"
        self.interfaces_d = self.root / "interfaces.d"
        self.interfaces_d.mkdir()
        self.interfaces.write_text(
            f"auto lo\niface lo inet loopback\n\niface {MANAGEMENT} inet manual\n\n"
            "auto vmbr0\niface vmbr0 inet dhcp\n"
            f"    bridge-ports {MANAGEMENT}\n    bridge-stp off\n\n"
            f"source {self.interfaces_d}/*\n"
        )
        self.bridge("vmbr0", [MANAGEMENT])
        self.nic(MANAGEMENT, carrier=True, speed=1000, master="vmbr0")
        self.nic(SPARE, carrier=False)

    def nic(self, name, carrier, speed=None, master=None, mac="aa:bb:cc:dd:ee:01"):
        directory = self.net / name
        directory.mkdir(exist_ok=True)
        (directory / "device").mkdir(exist_ok=True)
        (directory / "address").write_text(mac + "\n")
        (directory / "operstate").write_text("up\n" if carrier else "down\n")
        (directory / "carrier").write_text("1\n" if carrier else "0\n")
        (directory / "speed").write_text(f"{speed if speed else -1}\n")
        if master:
            link = directory / "master"
            if link.is_symlink():
                link.unlink()
            link.symlink_to(self.net / master)
            (self.net / master / "brif").mkdir(exist_ok=True)
            (self.net / master / "brif" / name).write_text("")

    def bridge(self, name, ports):
        directory = self.net / name
        directory.mkdir(exist_ok=True)
        (directory / "bridge").mkdir(exist_ok=True)
        (directory / "brif").mkdir(exist_ok=True)
        for port in ports:
            (directory / "brif" / port).write_text("")


ADDRESSES = [addr("vmbr0", "10.5.10.5/24"), addr(MANAGEMENT)]
ROUTE = [{"dst": "default", "dev": "vmbr0"}]


class HelperTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.fake = FakeNet(self.dir.name)
        for name, value in (("addr.json", ADDRESSES), ("route.json", ROUTE)):
            (pathlib.Path(self.dir.name) / name).write_text(json.dumps(value))

    def probe(self):
        return module.probe(
            str(self.fake.net),
            [str(self.fake.interfaces)],
            str(pathlib.Path(self.dir.name) / "addr.json"),
            str(pathlib.Path(self.dir.name) / "route.json"),
        )

    def test_lists_only_the_physical_ports_and_says_which_bridge_holds_each(self):
        facts = self.probe()

        self.assertEqual([n["name"] for n in facts["nics"]], [MANAGEMENT, SPARE])
        management = next(n for n in facts["nics"] if n["name"] == MANAGEMENT)
        self.assertEqual(management["master"], "vmbr0")
        self.assertEqual(management["configured_in"], ["vmbr0"])
        self.assertEqual(management["speed_mbps"], 1000)
        self.assertTrue(management["carrier"])

    def test_a_free_port_has_no_bridge_no_address_and_no_link(self):
        spare = next(n for n in self.probe()["nics"] if n["name"] == SPARE)

        self.assertIsNone(spare["master"])
        self.assertEqual(spare["configured_in"], [])
        self.assertEqual(spare["addresses"], [])
        self.assertFalse(spare["carrier"])
        self.assertIsNone(spare["speed_mbps"])

    def test_reports_the_bridges_their_ports_and_the_default_route(self):
        facts = self.probe()

        self.assertEqual(
            facts["bridges"],
            [{"name": "vmbr0", "ports": [MANAGEMENT], "addresses": ["10.5.10.5/24"]}],
        )
        self.assertEqual(facts["default_route_interface"], "vmbr0")

    def test_a_port_configured_in_a_file_but_not_yet_up_is_still_reported(self):
        (self.fake.interfaces_d / "other").write_text(
            f"auto vmbr9\niface vmbr9 inet manual\n    bridge-ports {SPARE}\n"
        )

        spare = next(
            n
            for n in module.probe(
                str(self.fake.net),
                [str(self.fake.interfaces), str(self.fake.interfaces_d / "other")],
                str(pathlib.Path(self.dir.name) / "addr.json"),
                str(pathlib.Path(self.dir.name) / "route.json"),
            )["nics"]
            if n["name"] == SPARE
        )

        self.assertEqual(spare["configured_in"], ["vmbr9"])

    def test_the_carrier_is_unknown_when_the_kernel_will_not_say(self):
        (self.fake.net / SPARE / "carrier").unlink()

        spare = next(n for n in self.probe()["nics"] if n["name"] == SPARE)

        self.assertIsNone(spare["carrier"])


@unittest.skipUnless(ANSIBLE, "ansible-playbook is not installed")
class StorageTaskTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        self.fake = FakeNet(self.root / "fake")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for command in ("ip", "ifup", "ifreload"):
            stub = bin_dir / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        self.calls_file = self.root / "calls.jsonl"
        self.storage_file = self.root / "interfaces.d-storage"
        self.answers = {
            "ip -j addr show": {"stdout": json.dumps(ADDRESSES)},
            "ip -j route show default": {"stdout": json.dumps(ROUTE)},
        }
        self.env = dict(
            os.environ,
            PATH=f"{bin_dir}:{os.environ['PATH']}",
            STUB_CALLS=str(self.calls_file),
            STUB_ANSWERS=str(self.root / "answers.json"),
            ANSIBLE_FILTER_PLUGINS=str(DEPLOY / "filter_plugins"),
            ANSIBLE_LOCAL_TEMP=str(self.root / "tmp"),
            ANSIBLE_HOME=str(self.root / "home"),
            ANSIBLE_NOCOLOR="1",
            ANSIBLE_LOCALHOST_WARNING="False",
            ANSIBLE_INVENTORY_UNPARSED_WARNING="False",
        )
        (self.root / "files").symlink_to(DEPLOY / "files")
        (self.root / "templates").symlink_to(DEPLOY / "templates")

    def calls(self):
        if not self.calls_file.exists():
            return []
        return [json.loads(line) for line in self.calls_file.read_text().splitlines()]

    def writes(self):
        return [c for c in self.calls() if c[0] in ("ifup", "ifreload") and c[1:] != ["--all", "--syntax-check"]]

    def run_tasks(self, task_file, variables=None):
        playbook = self.root / "play.yml"
        playbook.write_text(
            "- hosts: localhost\n"
            "  connection: local\n"
            "  gather_facts: no\n"
            f"  vars_files: ['{DEPLOY / 'vars' / 'pve-next.yml'}']\n"
            "  tasks:\n"
            f"    - ansible.builtin.import_tasks: {DEPLOY / 'tasks' / task_file}\n"
        )
        extra = self.root / "vars.json"
        extra.write_text(
            json.dumps(
                {
                    "ansible_python_interpreter": sys.executable,
                    "pve_sys_net": str(self.fake.net),
                    "pve_interfaces_files": [str(self.fake.interfaces)],
                    "pve_storage_interfaces_file": str(self.storage_file),
                    **(variables or {}),
                }
            )
        )
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        if self.calls_file.exists():
            self.calls_file.unlink()
        return subprocess.run(
            [ANSIBLE, "-i", "localhost,", "-e", f"@{extra}", str(playbook)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root),
        )

    # storage-bridge.yml

    def test_the_bridge_is_only_reported_unless_told_to_apply(self):
        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": SPARE})

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(self.storage_file.exists())
        self.assertEqual(self.writes(), [])
        self.assertIn("HELD: set PVE_STORAGE_BRIDGE=apply", result.stdout)

    def test_the_bridge_is_written_and_only_it_is_brought_up(self):
        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        text = self.storage_file.read_text()
        self.assertIn(f"iface vmbr1 inet manual\n    bridge-ports {SPARE}", text)
        settings = [line.strip() for line in text.splitlines() if line.strip() and not line.startswith("#")]
        # No address, gateway or VLAN: the port is untagged and the host is not on the storage network.
        self.assertEqual(
            settings,
            [
                f"iface {SPARE} inet manual",
                "auto vmbr1",
                "iface vmbr1 inet manual",
                f"bridge-ports {SPARE}",
                "bridge-stp off",
                "bridge-fd 0",
            ],
        )
        # vmbr0 is never reloaded: only the syntax check and `ifup vmbr1` run.
        self.assertEqual(self.writes(), [["ifup", "vmbr1"]])

    def test_it_needs_no_cable_to_write_the_bridge(self):
        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("link down", result.stdout)
        self.assertIn("expected until the cable is in", result.stdout)

    def test_the_port_has_no_default(self):
        result = self.run_tasks("storage-bridge.yml", {"pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("pve_storage_nic is not set", result.stdout)
        self.assertFalse(self.storage_file.exists())
        self.assertEqual(self.writes(), [])

    def test_it_refuses_the_port_the_management_bridge_uses(self):
        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": MANAGEMENT, "pve_storage_apply": True}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a free spare port", result.stdout)
        self.assertFalse(self.storage_file.exists())
        self.assertEqual(self.writes(), [])

    def test_it_refuses_a_port_that_holds_an_address(self):
        self.answers["ip -j addr show"] = {
            "stdout": json.dumps(ADDRESSES + [addr(SPARE, "192.168.1.9/24")])
        }

        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a free spare port", result.stdout)
        self.assertEqual(self.writes(), [])

    def test_it_refuses_a_port_another_stanza_already_configures(self):
        self.fake.interfaces.write_text(
            self.fake.interfaces.read_text()
            + f"\nauto vmbr7\niface vmbr7 inet manual\n    bridge-ports {SPARE}\n"
        )

        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a free spare port", result.stdout)

    def test_it_refuses_a_name_that_is_not_a_physical_port(self):
        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": "vmbr0", "pve_storage_apply": True}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.writes(), [])

    def test_a_second_run_changes_nothing(self):
        variables = {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        self.run_tasks("storage-bridge.yml", variables)
        # The bridge is now up with the port in it.
        self.fake.bridge("vmbr1", [SPARE])
        self.fake.nic(SPARE, carrier=False, master="vmbr1")

        result = self.run_tasks("storage-bridge.yml", variables)

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.writes(), [])
        self.assertIn("Nothing held.", result.stdout)

    def test_a_failed_syntax_check_puts_the_previous_file_back(self):
        self.storage_file.write_text("# the previous storage file\n")
        self.answers["ifreload --all --syntax-check"] = {"rc": 1}
        # ifreload_check_passed needs real stderr to excuse a failure; none is given here.

        result = self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.storage_file.read_text(), "# the previous storage file\n")
        self.assertEqual(self.writes(), [])

    # storage-verify.yml

    def verified_host(self, link=False, speed=None):
        self.fake.bridge("vmbr1", [SPARE])
        self.fake.nic(SPARE, carrier=link, speed=speed, master="vmbr1")
        self.run_tasks(
            "storage-bridge.yml", {"pve_storage_nic": SPARE, "pve_storage_apply": True}
        )

    def test_verify_passes_and_says_the_link_check_is_waiting_for_the_cable(self):
        self.verified_host(link=False)

        result = self.run_tasks("storage-verify.yml", {"pve_storage_nic": SPARE})

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("FAIL", result.stdout)
        self.assertIn("PASS - vmbr1 exists and has exactly enp5s0 as its port", result.stdout)
        self.assertIn("PAUSED - enp5s0 link check: STORAGE_LINKS_CABLED is not confirmed", result.stdout)

    def test_verify_fails_the_link_check_when_the_cable_is_confirmed_but_there_is_no_link(self):
        self.verified_host(link=False)

        result = self.run_tasks(
            "storage-verify.yml", {"pve_storage_nic": SPARE, "pve_links_cabled": True}
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FAIL - enp5s0 link is up", result.stdout)

    def test_verify_passes_the_link_check_with_the_speed_once_the_cable_is_in(self):
        self.verified_host(link=True, speed=10000)

        result = self.run_tasks(
            "storage-verify.yml", {"pve_storage_nic": SPARE, "pve_links_cabled": True}
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("PASS - enp5s0 link is up", result.stdout)
        self.assertIn("10000 Mbit/s", result.stdout)
        self.assertNotIn("PAUSED", result.stdout)

    def test_verify_fails_when_the_bridge_is_missing(self):
        result = self.run_tasks("storage-verify.yml", {"pve_storage_nic": SPARE})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FAIL - vmbr1 exists", result.stdout)

    def test_verify_changes_nothing(self):
        self.verified_host()
        before = self.storage_file.read_text()

        self.run_tasks("storage-verify.yml", {"pve_storage_nic": SPARE})

        self.assertEqual(self.writes(), [])
        self.assertEqual(self.storage_file.read_text(), before)

    # storage-probe.yml

    def test_probe_lists_each_port_and_changes_nothing(self):
        result = self.run_tasks("storage-probe.yml")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("enp5s0: aa:bb:cc:dd:ee:01, link down, in no bridge, no address", result.stdout)
        self.assertIn("enp2s0: aa:bb:cc:dd:ee:01, link up at 1000 Mbit/s, port of vmbr0", result.stdout)
        self.assertIn("vmbr0: ports enp2s0", result.stdout)
        self.assertEqual(self.writes(), [])


if __name__ == "__main__":
    unittest.main()
