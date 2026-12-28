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
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

import leftovers

leftovers.begin()

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"
HELPER = DEPLOY / "files" / "pve-storage-nic.py"
ANSIBLE = shutil.which("ansible-playbook")

spec = importlib.util.spec_from_file_location("pve_storage_nic", HELPER)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

# A checkout of ifupdown2 (github.com/CumulusNetworks/ifupdown2), the parser Proxmox uses. Its
# source is pure Python and not vendored here; the test that needs it is skipped without it.
IFUPDOWN2_SOURCE = os.environ.get("IFUPDOWN2_SOURCE")


def ifupdown2_vmbr1_ports(interfaces_file):
    """The bridge-ports ifupdown2's own parser reads for vmbr1, joined over every imported stanza."""
    import types

    # Its logger imports systemd, which a test machine may not have, and the parser never uses it.
    # The stand-in and every module imported under it are dropped again when the block ends, so
    # no other test sees them.
    with mock.patch.dict(sys.modules):
        journal = types.ModuleType("systemd.journal")
        journal.JournalHandler = object
        sys.modules["systemd"] = types.ModuleType("systemd")
        sys.modules["systemd.journal"] = journal
        sys.path.insert(0, IFUPDOWN2_SOURCE)
        try:
            from ifupdown2.ifupdown.networkinterfaces import networkInterfaces

            found = []
            parser = networkInterfaces(interfaces_file)
            parser.subscribe("iface_found", found.append)
            parser.load()
        finally:
            sys.path.remove(IFUPDOWN2_SOURCE)
    return sorted(
        {port for obj in found if obj.name == "vmbr1" for port in (obj.get_attr_value_first("bridge-ports") or "").split()}
    )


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

    def nic(self, name, carrier, speed=None, master=None, mac="aa:bb:cc:dd:ee:01", pci=("0x8086", "0x125c")):
        directory = self.net / name
        directory.mkdir(exist_ok=True)
        (directory / "device").mkdir(exist_ok=True)
        (directory / "device" / "vendor").write_text(pci[0] + "\n")
        (directory / "device" / "device").write_text(pci[1] + "\n")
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

    def guest_port(self, bridge, name):
        """A guest's tap or veth: a port of the bridge with no `device` link, as the kernel shows one."""
        (self.net / name).mkdir(exist_ok=True)
        (self.net / bridge / "brif").mkdir(exist_ok=True)
        (self.net / bridge / "brif" / name).write_text("")

    def storage_case(self, physical, guests, bridge="vmbr1"):
        """vmbr1 holding the physical ports `physical` (of nic1 and nic2) and the guest ports `guests`."""
        self.bridge(bridge, [])
        for name in ("nic1", "nic2"):
            self.nic(name, carrier=False, master=bridge if name in physical else None)
        for guest in guests:
            self.guest_port(bridge, guest)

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

    def test_reports_the_chip_of_each_port_by_its_pci_ids(self):
        # The guard repairs one chip (storage-guard.py), so the probe must say which chip a port is.
        self.fake.nic(SPARE, carrier=False, pci=("0x10ec", "0x8125"))

        facts = self.probe()

        spare = next(n for n in facts["nics"] if n["name"] == SPARE)
        self.assertEqual((spare["pci_vendor"], spare["pci_device"]), ("0x10ec", "0x8125"))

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
            [{"name": "vmbr0", "physical_ports": [MANAGEMENT], "other_ports": [], "addresses": ["10.5.10.5/24"]}],
        )
        self.assertEqual(facts["default_route_interface"], "vmbr0")

    # Intent: HOO-679 part storage-move-tooling - a running guest's tap on vmbr1 is not a
    # port of the host's wiring, so the report keeps it apart from the physical ports.
    def test_a_bridge_lists_its_physical_ports_apart_from_its_guest_ports(self):
        self.fake.storage_case(["nic1"], ["tap120144i1"])

        vmbr1 = next(b for b in self.probe()["bridges"] if b["name"] == "vmbr1")

        self.assertEqual(vmbr1["physical_ports"], ["nic1"])
        self.assertEqual(vmbr1["other_ports"], ["tap120144i1"])

    def test_a_bridge_with_only_a_guest_port_has_no_physical_port(self):
        self.fake.storage_case([], ["tap120144i1"])

        vmbr1 = next(b for b in self.probe()["bridges"] if b["name"] == "vmbr1")

        self.assertEqual(vmbr1["physical_ports"], [])
        self.assertEqual(vmbr1["other_ports"], ["tap120144i1"])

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

    def test_a_fifo_named_like_an_interfaces_file_is_skipped_not_opened(self):
        fifo = pathlib.Path(self.dir.name) / "fifo"
        os.mkfifo(fifo)
        result = []
        worker = threading.Thread(target=lambda: result.append(module.bridge_ports_configured([str(fifo)])), daemon=True)
        worker.start()
        worker.join(10)

        self.assertEqual(result, [{}])

    # Intent, from the review of verify-storage's refusal: the file whose type was checked is the
    # file that is read. Each case puts something else at the path right after the first look at it.
    def test_the_file_whose_type_was_checked_is_read_when_something_else_takes_its_path(self):
        other = pathlib.Path(self.dir.name) / "other"
        other.write_text("another file\n")
        replacements = {
            "a FIFO": os.mkfifo,
            "a link to a file": lambda path: path.symlink_to(other),
            "a directory": os.mkdir,
            "nothing": lambda path: None,
        }
        for name, put in replacements.items():
            with self.subTest(replaced_by=name):
                # A path of its own, because writing to a FIFO that a failed case left would wait.
                path = pathlib.Path(self.dir.name) / name
                path.write_text("the storage file\n")
                replaced = []

                def then_replace(look):
                    def look_then_replace(looked_at):
                        seen = look(looked_at)
                        if not replaced:
                            replaced.append(True)
                            path.unlink()
                            put(path)
                        return seen

                    return look_then_replace

                result = []
                looks = {"lstat": then_replace(os.lstat), "fstat": then_replace(os.fstat)}
                with mock.patch.multiple(module.os, **looks):
                    worker = threading.Thread(target=lambda: result.append(module.regular_file_text(str(path))), daemon=True)
                    worker.start()
                    worker.join(10)
                self.assertEqual((replaced, result), ([True], ["the storage file\n"]))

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

    def run_tasks(self, task_file, variables=None, timeout=None, inventory="localhost,"):
        playbook = self.root / "play.yml"
        playbook.write_text(
            "- hosts: all\n"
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
            [ANSIBLE, "-i", inventory, "-e", f"@{extra}", str(playbook)],
            env=self.env,
            capture_output=True,
            text=True,
            cwd=str(self.root),
            timeout=timeout,
            stdin=subprocess.DEVNULL,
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

    # Intent: HOO-679 part storage-move-tooling (review finding). The move rewrites the storage
    # stanza of a host that already has one for nic1. ifupdown2 imports every file under
    # interfaces.d and joins the bridge-ports of each vmbr1 stanza, so no file but `storage`
    # may be left there, or the move reattaches nic1.
    PREVIOUS_STANZA = (
        "iface nic1 inet manual\nauto vmbr1\niface vmbr1 inet manual\n"
        "    bridge-ports nic1\n    bridge-stp off\n    bridge-fd 0\n"
    )

    def move_over_a_previous_stanza(self, syntax_ok):
        self.storage_file = self.fake.interfaces_d / "storage"
        self.storage_file.write_text(self.PREVIOUS_STANZA)
        self.fake.storage_case([], ["tap120144i1"])
        self.answers["ifreload --all --syntax-check"] = {"rc": 0 if syntax_ok else 1}
        self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

    def test_the_move_leaves_one_storage_stanza_in_the_imported_directory_even_when_the_syntax_check_fails(self):
        for syntax_ok in (True, False):
            with self.subTest(syntax_ok=syntax_ok):
                self.move_over_a_previous_stanza(syntax_ok)

                self.assertEqual([f.name for f in self.fake.interfaces_d.iterdir()], ["storage"])
                joined = module.bridge_ports_configured(
                    [str(self.fake.interfaces), *map(str, sorted(self.fake.interfaces_d.glob("*")))]
                )
                self.assertEqual(
                    {port for port, bridges in joined.items() if "vmbr1" in bridges},
                    {"nic2"} if syntax_ok else {"nic1"},
                )

    @unittest.skipUnless(IFUPDOWN2_SOURCE, "set IFUPDOWN2_SOURCE to a checkout of ifupdown2 to read it with the real parser")
    def test_ifupdown2_itself_reads_one_vmbr1_stanza_after_the_move(self):
        for syntax_ok in (True, False):
            with self.subTest(syntax_ok=syntax_ok):
                self.move_over_a_previous_stanza(syntax_ok)

                self.assertEqual(
                    ifupdown2_vmbr1_ports(str(self.fake.interfaces)), ["nic2"] if syntax_ok else ["nic1"]
                )

    # Intent: HOO-679 part storage-move-tooling (review findings). The play removes only what
    # it created, and a failed `ifup` that already attached the port is undone.
    def test_a_directory_at_the_storage_path_is_refused_and_left_alone(self):
        self.storage_file.mkdir()
        (self.storage_file / "keep").write_text("not ours\n")
        self.fake.storage_case([], ["tap120144i1"])

        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a regular file", result.stdout)
        self.assertEqual((self.storage_file / "keep").read_text(), "not ours\n")
        self.assertEqual(self.writes(), [])

    def test_a_failed_syntax_check_removes_the_file_this_run_created(self):
        self.fake.storage_case([], [])
        self.answers["ifreload --all --syntax-check"] = {"rc": 1}

        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.storage_file.exists())
        self.assertNotIn(["ip", "link", "set", "nic2", "nomaster"], self.calls())

    def test_a_failed_ifup_takes_the_new_port_back_out_of_the_bridge_and_restores_the_file(self):
        self.storage_file.write_text("# the previous storage file\n")
        self.fake.storage_case([], ["tap120144i1"])
        self.answers["ifup vmbr1"] = {"rc": 1}

        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(["ip", "link", "set", "nic2", "nomaster"], self.calls())
        self.assertEqual(self.storage_file.read_text(), "# the previous storage file\n")

    def stub(self, name, body):
        """Replaces a stand-in command by one that logs its call, then runs `body` (Python)."""
        path = self.root / "bin" / name
        path.write_text(STUB.replace("sys.stdout.write(answer", body + "\nsys.stdout.write(answer", 1))
        path.chmod(0o755)

    def attaching_ifup(self):
        """`ifup vmbr1` as the kernel does it: nic2 joins vmbr1, then the command fails."""
        self.stub(
            "ifup",
            f"os.symlink({str(self.fake.net / 'vmbr1')!r}, {str(self.fake.net / 'nic2' / 'master')!r})\n"
            "answer = {'rc': 1}",
        )

    def test_a_failed_ifup_says_the_port_was_taken_out_only_when_it_checked_that_it_was(self):
        self.fake.storage_case([], ["tap120144i1"])
        self.attaching_ifup()
        self.stub("ip", f"os.unlink({str(self.fake.net / 'nic2' / 'master')!r})")

        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(["ip", "link", "set", "nic2", "nomaster"], self.calls())
        self.assertIn("nic2 is in no bridge now (checked)", " ".join(result.stdout.split()))
        self.assertNotIn("STILL A PORT", result.stdout)

    def test_a_failed_ifup_whose_detachment_does_not_work_says_the_port_is_still_in_the_bridge(self):
        self.fake.storage_case([], ["tap120144i1"])
        self.attaching_ifup()
        self.stub("ip", "sys.exit(2)")

        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("nic2 IS STILL A PORT OF vmbr1", " ".join(result.stdout.split()))
        self.assertNotIn("is in no bridge now", result.stdout)

    # Intent: HOO-679 review finding. The path check runs before anything opens the file: a FIFO
    # at the storage path blocks any open, and the facts script reads the interfaces files.
    def test_a_fifo_at_the_storage_path_is_refused_before_anything_opens_it(self):
        os.mkfifo(self.storage_file)
        self.fake.storage_case([], [])

        result = self.run_tasks(
            "storage-bridge.yml",
            {
                "pve_storage_nic": "nic2",
                "pve_storage_apply": True,
                "pve_interfaces_files": [str(self.fake.interfaces), str(self.storage_file)],
            },
            timeout=90,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a regular file", result.stdout)
        self.assertEqual(self.writes(), [])


    def test_a_failed_ifup_leaves_a_port_that_was_already_in_the_bridge_where_it_was(self):
        self.fake.storage_case(["nic2"], [])
        self.answers["ifup vmbr1"] = {"rc": 1}

        result = self.run_tasks("storage-bridge.yml", {"pve_storage_nic": "nic2", "pve_storage_apply": True})

        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(["ip", "link", "set", "nic2", "nomaster"], self.calls())
        self.assertFalse(self.storage_file.exists())

    # Rule (HOO-679): deploy-storage writes vmbr1 only when it holds no physical port but the
    # named one, verify-storage passes only when the named port is its one physical port, and
    # guest ports never change either verdict. Bounded check: every set of physical ports
    # drawn from nic1 and nic2, with no guest port, one tap and a tap plus a veth, for each
    # named port, run through the real task files. The expected answers come from the set.
    GUEST_SETS = ([], ["tap120144i1"], ["tap120144i1", "veth200i0"])

    def test_the_bridge_is_judged_by_its_physical_ports_for_every_port_set(self):
        cases = 0
        for physical in ([], ["nic1"], ["nic2"], ["nic1", "nic2"]):
            for guests in self.GUEST_SETS:
                for named in ("nic1", "nic2"):
                    with self.subTest(physical=physical, guests=guests, named=named):
                        self.fake = FakeNet(self.root / f"case{cases}")
                        cases += 1
                        self.fake.storage_case(physical, guests)
                        if self.storage_file.exists():
                            self.storage_file.unlink()

                        result = self.run_tasks(
                            "storage-bridge.yml", {"pve_storage_nic": named, "pve_storage_apply": True}
                        )

                        if set(physical) <= {named}:
                            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                            self.assertEqual(self.writes(), [["ifup", "vmbr1"]])
                            self.assertIn(f"    bridge-ports {named}\n", self.storage_file.read_text())
                        else:
                            self.assertNotEqual(result.returncode, 0)
                            self.assertEqual(self.writes(), [])
                            self.assertFalse(self.storage_file.exists())

                        verdict = self.run_tasks(
                            "storage-verify.yml", {"pve_storage_nic": named}
                        )
                        bridge_check = f"vmbr1 exists and has exactly {named} as its physical port"
                        passes = physical == [named]
                        self.assertIn(("PASS - " if passes else "FAIL - ") + bridge_check, verdict.stdout)
                        # Whole-run verdict: the only other failing check is the stanza file, which
                        # exists only after a deploy that was allowed to write it.
                        if passes:
                            self.assertEqual(verdict.returncode, 0, verdict.stdout + verdict.stderr)
                        else:
                            self.assertNotEqual(verdict.returncode, 0)
        self.assertEqual(cases, 24)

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
        self.assertIn("PASS - vmbr1 exists and has exactly enp5s0 as its physical port", result.stdout)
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

    def test_the_ready_check_passes_with_the_snippet_and_prints_the_speed_of_each_port(self):
        self.verified_host(link=True, speed=1000)
        snippets = self.root / "snippets"
        snippets.mkdir()
        (snippets / "k8s-main-user.yaml").write_text("#cloud-config\n")

        result = self.run_tasks(
            "storage-verify.yml",
            {
                "pve_storage_nic": SPARE,
                "pve_links_cabled": True,
                "pve_ready_snippet": "k8s-main-user.yaml",
                "pve_snippet_dir": str(snippets),
            },
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(f"PASS - k8s-main-user.yaml is a file in {snippets}", result.stdout)
        self.assertIn("INFO - enp5s0: link up, negotiated 1000 Mbit/s (the storage port)", result.stdout)
        self.assertIn("INFO - enp2s0: link up, negotiated 1000 Mbit/s", result.stdout)

    def test_the_ready_check_prints_a_down_port_with_no_speed_as_unknown_not_as_a_speed(self):
        # The spare port has no carrier and no speed file reading: the line must say so, never a speed.
        self.verified_host(link=False, speed=None)
        snippets = self.root / "snippets"
        snippets.mkdir()
        (snippets / "k8s-main-user.yaml").write_text("#cloud-config\n")

        result = self.run_tasks(
            "storage-verify.yml",
            {
                "pve_storage_nic": SPARE,
                "pve_ready_snippet": "k8s-main-user.yaml",
                "pve_snippet_dir": str(snippets),
            },
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("INFO - enp5s0: link down, negotiated speed unknown (the storage port)", result.stdout)
        self.assertNotRegex(result.stdout, r"enp5s0: link (up|down), negotiated \d+ Mbit/s")

    def test_the_ready_check_fails_when_the_snippet_is_missing(self):
        self.verified_host(link=True, speed=1000)
        snippets = self.root / "snippets"
        snippets.mkdir()

        result = self.run_tasks(
            "storage-verify.yml",
            {
                "pve_storage_nic": SPARE,
                "pve_ready_snippet": "k8s-main-user.yaml",
                "pve_snippet_dir": str(snippets),
            },
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"FAIL - k8s-main-user.yaml is a file in {snippets}", result.stdout)

    def test_the_ready_check_fails_when_a_directory_sits_where_the_snippet_goes(self):
        self.verified_host(link=True, speed=1000)
        snippets = self.root / "snippets"
        (snippets / "k8s-main-user.yaml").mkdir(parents=True)

        result = self.run_tasks(
            "storage-verify.yml",
            {
                "pve_storage_nic": SPARE,
                "pve_ready_snippet": "k8s-main-user.yaml",
                "pve_snippet_dir": str(snippets),
            },
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FAIL - k8s-main-user.yaml is a file in", result.stdout)

    def test_verify_for_pve_next_adds_no_snippet_or_speed_line(self):
        self.verified_host(link=True, speed=1000)

        result = self.run_tasks(
            "storage-verify.yml", {"pve_storage_nic": SPARE, "pve_links_cabled": True}
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("k8s-main-user.yaml", result.stdout)
        self.assertNotIn("INFO - ", result.stdout)

    def python_that_records_opens_of(self, paths):
        """An interpreter for the modules that logs each open of `paths`, and refuses it for a FIFO.

        Refusing it lets a run that opens the FIFO end and fail the test, where the real open
        would block for good. An O_PATH handle opens nothing, so it is not logged; an open through
        one is, by the path the handle holds.
        """
        hook = self.root / "hook"
        hook.mkdir()
        log = self.root / "opens.jsonl"
        log.touch()
        (hook / "sitecustomize.py").write_text(
            "import json, os, stat, sys\n"
            f"paths = {[str(path) for path in paths]!r}\n"
            "def record(event, args):\n"
            "    if event != 'open' or not isinstance(args[0], (str, bytes)) or args[2] & os.O_PATH:\n"
            "        return\n"
            "    path = os.fsdecode(args[0])\n"
            "    path = os.path.realpath(path) if path.startswith(('/dev/fd/', '/proc/self/fd/')) else path\n"
            "    if path not in paths:\n"
            "        return\n"
            f"    with open({str(log)!r}, 'a') as handle:\n"
            "        handle.write(json.dumps(path) + '\\n')\n"
            "    if os.path.exists(args[0]) and stat.S_ISFIFO(os.stat(args[0]).st_mode):\n"
            "        raise BlockingIOError('this open would block')\n"
            "sys.addaudithook(record)\n"
        )
        python = self.root / "python"
        python.write_text(f'#!/bin/sh\nPYTHONPATH={shlex.quote(str(hook))} exec {shlex.quote(sys.executable)} "$@"\n')
        python.chmod(0o755)
        return python, lambda: [json.loads(line) for line in log.read_text().splitlines()]

    # Rule, from the request to fail promptly on a FIFO or another non-regular file without trying
    # to read it: the file check passes only for a regular file with the text deploy-storage
    # writes, opens nothing else at the path, and always gives its verdict. Bounded check: every
    # kind of thing an unprivileged account can have at a path, directly and behind a link, each
    # as one host of a single run through the real task file. A block device needs root to make.
    # The path is among the interfaces files too, as on a node, so a scan of those would show here.
    @unittest.skipUnless(hasattr(os, "O_PATH"), "only Linux has a handle that opens nothing")
    def test_verify_opens_only_a_regular_storage_file_and_gives_a_verdict_for_every_kind_of_path(self):
        self.verified_host()
        right = self.storage_file.read_text()
        things = self.root / "things"
        things.mkdir()
        (things / "right-text").write_text(right)
        (things / "other-text").write_text(right.replace(SPARE, MANAGEMENT))
        (things / "not-text").write_bytes(b"\xff\xfe\x00")
        os.mkfifo(things / "fifo")
        (things / "directory").mkdir()
        # Bound by its relative name: a socket's path has a length limit that a temporary folder can exceed.
        subprocess.run(
            [sys.executable, "-c", "import socket; socket.socket(socket.AF_UNIX).bind('socket')"], cwd=things, check=True
        )
        regular = ("right-text", "other-text", "not-text")
        direct = {name: things / name for name in (*regular, "fifo", "directory", "socket", "nothing")}
        direct["character-device"] = pathlib.Path(os.devnull)
        paths = {**direct, "below-a-file": things / "right-text" / "storage"}
        for name, thing in direct.items():
            paths[f"link-to-{name}"] = things / f"link-to-{name}"
            paths[f"link-to-{name}"].symlink_to(thing)
        python, opens = self.python_that_records_opens_of(paths.values())

        result = self.run_tasks(
            "storage-verify.yml",
            {
                "pve_storage_nic": SPARE,
                "ansible_python_interpreter": str(python),
                "paths": {name: str(path) for name, path in paths.items()},
                "pve_storage_interfaces_file": "{{ paths[inventory_hostname] }}",
                "pve_interfaces_files": ["{{ paths[inventory_hostname] }}"],
            },
            timeout=120,
            inventory=",".join(paths) + ",",
        )

        for name, path in paths.items():
            with self.subTest(at_the_path=name):
                passes = name == "right-text"
                self.assertIn(f'"{"PASS" if passes else "FAIL"} - {path} is what apps/pve writes"', result.stdout)
                self.assertRegex(result.stdout, rf"(?m)^{name}\s+: .*\bfailed={0 if passes else 1}\b")
        self.assertEqual(sorted(opens()), sorted(str(paths[name]) for name in regular))
        self.assertEqual(result.stdout.count('"FAIL - '), len(paths) - 1, "each path but the right text fails the file check alone")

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
        self.assertIn("enp5s0: aa:bb:cc:dd:ee:01, chip 0x8086:0x125c, link down, in no bridge, no address", result.stdout)
        self.assertIn("enp2s0: aa:bb:cc:dd:ee:01, chip 0x8086:0x125c, link up at 1000 Mbit/s, port of vmbr0", result.stdout)
        self.assertIn("vmbr0: physical ports enp2s0", result.stdout)
        self.assertEqual(self.writes(), [])


if __name__ == "__main__":
    unittest.main()
