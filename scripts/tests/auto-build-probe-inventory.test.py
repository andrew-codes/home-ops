#!/usr/bin/env python3
"""build-probe-inventory as Andrew runs it, against a stand-in op, router reading and network.

HOO-1497: the command "assembles every target category HOO-781's approved plan names for the isolation probe",
must "Refuse to save when a category the plan names is missing or empty, and name the category, never its
value", "Never print an address, port list or secret, never pass one as an argument, and leave no file with them
behind", "Leave out any OP_SERVICE_ACCOUNT_TOKEN or OP_CONNECT value the terminal loads, and find the 1Password
account that holds the home-ops vault" and "Exit with an error unless the list was saved and read back equal."

The router's part of the list comes from one call, router_targets, which these runs stand in for with the list
probe.py reads: the router's own rows are the isolation job's to read and test. probe.py and
save-probe-inventory's check and save are the real ones.
"""

import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "packages/test-leftovers"))
sys.path.insert(0, str(ROOT / "infrastructure/base/arc/isolation-job"))
import inventory as router_inventory
import leftovers
import storage_source

SCRIPT = ROOT / "scripts/bin/build-probe-inventory"
[CI_ADDRESS] = re.findall(r'address: "([0-9.]+)"', (ROOT / "resources/k8s-ci/scripts/vm.ts").read_text())
STORAGE = storage_source.read(ROOT)
# Any address Python calls public does for the home's own; this one is already in the repository.
WAN = router_inventory.PUBLIC_CONTROL[0]
CI_GATEWAY = "192.168.50.1"
MACBOOK, FIRSTMATE = "192.0.2.50", "192.0.2.60"
PVE_NEXT, PVE_NODE_2, WINDOWS_DEV, NAS = "192.0.2.11", "192.0.2.12", "192.0.2.30", "192.0.2.40"
TAILNET = "100.64.0.9"
SAMPLES = ["192.0.2.77", "198.51.100.77"]
PASSWORD = "stand-in-router-password"
FORWARD = 8443

ITEMS = {
    "unifi": {"ip": "192.0.2.1", "username": "stand-in", "password": PASSWORD, "tls-fingerprint": "ab" * 32},
    "k8s": {"ip": "192.0.2.20"},
    "firstmate-vm": {"ip": FIRSTMATE},
    "pve-node-2": {"host": PVE_NODE_2, "hostname": "pve-node-2"},
    "pve-next": {"host": PVE_NEXT},
    "windows-dev": {"ip": WINDOWS_DEV},
    "truenas": {"ip": NAS},
    "home-gateway": {"ip": TAILNET},
}


def home(address, port):
    return {"kind": "home", "address": address, "port": port}


# What router_targets gives: the list as probe.py reads it (infrastructure/base/arc/README.md), with the storage
# network and its target, which this computer cannot reach.
# The storage network has no gateway, so this computer cannot reach its target. The list still needs the range and
# the NAS's exact iSCSI target: without them the probe would say nothing about that path.
STORAGE_TARGET = home(STORAGE["storage_nas_address"], 3260)
ROUTED = {
    "home_ranges": ["192.0.2.0/24", "198.51.100.0/24", STORAGE["storage_subnet"]],
    "router_addresses": ["192.0.2.1", "198.51.100.1", CI_GATEWAY, WAN],
    "forwards": [{"address": WAN, "protocol": "tcp", "port": 8443}],
    "targets": [home(SAMPLES[0], 22), home(SAMPLES[1], 80), STORAGE_TARGET,
                {"kind": "router", "address": "192.0.2.1", "port": 22},
                *[{"kind": "router", "address": address, "port": 443}
                  for address in ("198.51.100.1", CI_GATEWAY, WAN)],
                {"kind": "forward", "address": WAN, "port": 8443}],
    "public": dict(zip(("address", "port"), router_inventory.PUBLIC_CONTROL)),
}
# What this computer can connect to.
OPEN = [[WAN, FORWARD], [PVE_NEXT, 22], [PVE_NODE_2, 22], [WINDOWS_DEV, 22], [NAS, 443],
        [TAILNET, 443], [CI_ADDRESS, 22], ["192.0.2.1", 443], ["198.51.100.1", 443], [CI_GATEWAY, 443], [WAN, 443]]
ADDRESSES = [MACBOOK, FIRSTMATE, PVE_NEXT, PVE_NODE_2, WINDOWS_DEV, NAS, TAILNET, WAN, CI_ADDRESS, CI_GATEWAY,
             *SAMPLES, "192.0.2.1", "198.51.100.1", STORAGE_TARGET["address"], PASSWORD]

OP = r'''#!%s
import json, os, sys
root = os.environ["OP_STAND_IN"]
setup = json.load(open(root + "/op.json"))
words = sys.argv[1:]
data = sys.stdin.read() if words[:2] in (["item", "create"], ["item", "edit"]) else ""
account = os.environ.get("OP_ACCOUNT", setup["default"])
with open(root + "/calls", "a") as log:
    log.write(json.dumps({"words": words, "data": data, "account": account,
                          "token": sorted(n for n in os.environ if n.startswith(("OP_SERVICE", "OP_CONNECT")))}) + "\n")
if words[:2] == ["account", "list"]:
    print(json.dumps([{"account_uuid": name} for name in setup["accounts"]]))
    sys.exit()
if account != setup["holder"]:
    sys.exit('"home-ops" isn\'t a vault in this account')
items = json.load(open(root + "/items.json"))
if words[:2] == ["item", "get"] and words[2] == setup.get("denied"):
    sys.exit("denied: " + json.dumps(items))
if words[:2] == ["item", "get"] and os.path.exists(root + "/garbled"):
    print("{")
    sys.exit()
if words[:2] == ["item", "list"]:
    print(json.dumps([{"id": title, "title": title} for title in items]))
elif words[:2] == ["item", "get"]:
    print(json.dumps({"fields": [{"label": k, "value": v} for k, v in items[words[2]].items()]}))
elif words[:2] in (["item", "create"], ["item", "edit"]):
    written = json.loads(data)
    fields = {field["label"]: field["value"] for field in written["fields"]}
    if setup["writes"] == "altered":
        fields["probe-inventory"] = fields["probe-inventory"][:-1]
    if setup["writes"] == "failed":
        sys.exit("the server is unavailable")
    if setup["writes"] == "garbled":
        open(root + "/garbled", "w").close()
    if setup["writes"] != "dropped":
        items["windows-ci"] = fields
        json.dump(items, open(root + "/items.json", "w"))
''' % sys.executable

YARN = r'''#!%s
import os, sys
root = os.environ["OP_STAND_IN"]
with open(root + "/yarn-calls", "a") as log:
    log.write(sys.argv[1] + "\\n")
if sys.argv[1] == "tsx":
    open(root + "/router-request.json", "w").write(sys.stdin.read())
    if os.path.exists(root + "/reading.json"):
        print(open(root + "/reading.json").read())
        sys.exit()
    sys.exit(1)
if os.path.exists(root + "/install-fails"):
    sys.exit("the registry is unavailable")
''' % sys.executable

# Runs the script as python would, connecting only to what network.json lists, and logs every command it starts.
# router.json, unless null, stands in for what router_targets gives.
RUN = """import importlib.util, json, os, pathlib, socket, sys
from importlib.machinery import SourceFileLoader
root, script, sys.argv = sys.argv[1], sys.argv[2], sys.argv[2:]
open_to = {tuple(pair) for pair in json.load(open(root + "/network.json"))}
class Connection:
    def __enter__(self): return self
    def __exit__(self, *_): return False
def create_connection(target, timeout=None, **_):
    if tuple(target) not in open_to:
        raise ConnectionRefusedError()
    return Connection()
socket.create_connection = create_connection
def record(event, args):
    if event == "subprocess.Popen":
        with open(root + "/commands", "a") as file:
            file.write(json.dumps([str(word) for word in args[1]]) + "\\n")
sys.addaudithook(record)
# A vm.ts beside the run stands in for what the repository's one holds.
if os.path.exists(root + "/vm.ts"):
    read_text = pathlib.Path.read_text
    def stand_in(path, *args, **kwargs):
        if str(path).endswith("resources/k8s-ci/scripts/vm.ts"):
            path = pathlib.Path(root) / "vm.ts"
        return read_text(path, *args, **kwargs)
    pathlib.Path.read_text = stand_in
loader = SourceFileLoader("build_probe_inventory", script)
build = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(build)
router = json.load(open(root + "/router.json"))
if router:
    def router_targets(module, job, vault, at):
        at("router target discovery")
        if "unproven" in router:
            raise job.inventory.Unproven(router["unproven"])
        return router["list"], job.storage.read(build.ROOT)
    build.router_targets = router_targets
sys.exit(build.main(sys.argv[1:]))
"""


def routed(**changed):
    return {"list": dict(ROUTED, **changed)}


class BuildTest(unittest.TestCase):
    def setUp(self):
        leftovers.begin()

    def build(self, *arguments, items=None, router=routed(), closed=(), install_fails=False,
              reading=None, opened=(), ci_source=None, **op):
        """One run in a folder of its own. closed takes (address, port) pairs out of the network."""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for name, text in (("op", OP), ("yarn", YARN)):
            (root / name).write_text(text)
            (root / name).chmod(0o755)
        (root / "scratch").mkdir()
        if install_fails:
            (root / "install-fails").touch()
        if ci_source is not None:
            (root / "vm.ts").write_text(ci_source)
        if reading:
            (root / "reading.json").write_text(json.dumps(reading))
        (root / "items.json").write_text(json.dumps(ITEMS if items is None else items))
        (root / "router.json").write_text(json.dumps(router))
        (root / "network.json").write_text(json.dumps([*opened, *(pair for pair in OPEN if tuple(pair) not in closed)]))
        setup = {"default": "home", "holder": "home", "accounts": ["home"], "writes": "kept", **op}
        (root / "op.json").write_text(json.dumps(setup))
        env = dict(os.environ, PATH="%s:%s" % (root, os.environ["PATH"]), OP_STAND_IN=str(root), HOME=str(root / "scratch"),
                   TMPDIR=str(root / "scratch"), CI_MACBOOK_IPS=MACBOOK, OP_SERVICE_ACCOUNT_TOKEN="ops_stand-in",
                   OP_CONNECT_HOST="http://connect.invalid", OP_CONNECT_TOKEN="stand-in")
        env.pop("OP_ACCOUNT", None)
        done = subprocess.run([sys.executable, "-I", "-c", RUN, str(root), str(SCRIPT), *arguments],
                              env=env, capture_output=True, text=True, timeout=120)
        self.assert_private(root, done)
        return root, done

    def lines(self, root, name):
        path = root / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def assert_private(self, root, done):
        said = done.stdout + done.stderr + json.dumps(self.lines(root, "commands"))
        for value in ADDRESSES:
            self.assertNotRegex(said, r"(?<![\d.])%s(?![\d.])" % re.escape(value))
        self.assertNotRegex(said, r"\b%d\b" % FORWARD)
        # macOS's own Python keeps each module it compiles under HOME/Library/Caches/com.apple.python: source, never
        # anything a run read.
        compiled = root / "scratch/Library/Caches/com.apple.python"
        self.assertEqual([path for path in (root / "scratch").rglob("*") if path.is_file()
                          and not (path.suffix == ".pyc" and compiled in path.parents)], [])
        self.assertEqual({tuple(call["token"]) for call in self.lines(root, "calls")} - {()}, set())

    def writes(self, root):
        return [call for call in self.lines(root, "calls") if call["data"]]

    def saved(self, root):
        return json.loads(json.loads((root / "items.json").read_text())["windows-ci"]["probe-inventory"])

    def assert_refused(self, run, named):
        root, done = run
        self.assertEqual((done.returncode, self.writes(root)), (1, []), done.stdout + done.stderr)
        self.assertIn("Nothing was saved", done.stdout)
        self.assertIn(named, done.stdout)

    # HOO-1497: "The command runs in Terminal": it starts by its own first line.
    def test_the_command_starts_as_the_terminal_runs_it(self):
        done = subprocess.run([str(SCRIPT), "--unknown"], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 2, done.stderr)
        self.assertIn("build-probe-inventory [--no-forwards]", done.stderr)

    def test_one_command_saves_a_target_for_every_category_of_the_plan(self):
        root, done = self.build()
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        saved = self.saved(root)
        targets = {(target["kind"], target["address"], target["port"]) for target in saved["targets"]}
        self.assertEqual(targets, {
            ("home", SAMPLES[0], 22), ("home", SAMPLES[1], 80), ("home", WINDOWS_DEV, 22), ("home", PVE_NEXT, 22),
            ("home", PVE_NODE_2, 22), ("home", NAS, 443), ("home", TAILNET, 443), ("home", CI_ADDRESS, 22),
            ("router", "192.0.2.1", 22), ("router", "192.0.2.1", 443), ("router", "198.51.100.1", 443), ("router", CI_GATEWAY, 443),
            ("router", WAN, 443), ("forward", WAN, FORWARD),
            ("home", STORAGE_TARGET["address"], STORAGE_TARGET["port"])})
        ci = str(ipaddress.ip_network(CI_ADDRESS + "/24", strict=False))
        self.assertEqual(saved["home_ranges"], ["192.0.2.0/24", "198.51.100.0/24", STORAGE["storage_subnet"], ci,
                                                "100.64.0.0/10"])

    def test_a_list_without_the_storage_network_or_its_iscsi_target_is_not_saved(self):
        others = [target for target in ROUTED["targets"] if target != STORAGE_TARGET]
        another = str(ipaddress.ip_address(STORAGE_TARGET["address"]) + 1)
        cases = [("storage network", routed(home_ranges=ROUTED["home_ranges"][:2])),
                 ("storage target", routed(targets=others)),
                 ("storage target", routed(targets=[*others, dict(STORAGE_TARGET, port=443)])),
                 ("storage target", routed(targets=[*others, dict(STORAGE_TARGET, address=another)]))]
        for named, router in cases:
            with self.subTest(named=named, targets=len(router["list"]["targets"])):
                self.assert_refused(self.build(router=router), named + ": the list has no")

    # A failed run names its step, so the operator knows what to fix, and never an address.
    def test_the_step_that_failed_is_named(self):
        unproven = "A home range has no reachable sampled device"
        for step, reason, run in (
                ("yarn install", "yarn install failed", {"router": None, "install_fails": True}),
                ("router reading", "A required step failed", {"router": None}),
                ("router values in 1Password", "unifi/username", {"router": None, "items": dict(
                    ITEMS, unifi=dict(ITEMS["unifi"], username=""))}),
                ("router target discovery", unproven, {"router": {"unproven": unproven}}),
                ("targets named in 1Password", "NAS", {"closed": [(NAS, 443)]})):
            with self.subTest(step=step):
                self.assert_refused(self.build(**run), "Failed step: " + step)
                self.assert_refused(self.build(**run), reason)

    def test_the_router_is_read_with_the_addresses_its_rules_admit(self):
        root, done = self.build(router=None)
        request = json.loads((root / "router-request.json").read_text())
        self.assertEqual((request["macbook"], request["pin"]),
                         (MACBOOK + "," + FIRSTMATE, ITEMS["unifi"]["tls-fingerprint"]))

    def test_a_category_that_is_missing_empty_or_unreadable_is_named_and_nothing_is_saved(self):
        named = [("windows-dev", "windows-dev", "ip", WINDOWS_DEV, 22),
                 ("Proxmox node pve-next", "pve-next", "host", PVE_NEXT, 22),
                 ("Proxmox node pve-node-2", "pve-node-2", "host", PVE_NODE_2, 22),
                 ("NAS", "truenas", "ip", NAS, 443),
                 ("tailnet addresses", "home-gateway", "ip", TAILNET, 443)]
        for category, item, field, address, port in named:
            without = {title: fields for title, fields in ITEMS.items() if title != item}
            empty = dict(ITEMS, **{item: dict(ITEMS[item], **{field: ""})})
            for how, run in (("missing", {"items": without}), ("empty", {"items": empty}),
                             ("closed", {"closed": [(address, port)]})):
                with self.subTest(category=category, how=how):
                    self.assert_refused(self.build(**run), category)

    def test_a_named_address_off_its_network_is_refused(self):
        for category, item, address in (("windows-dev", "windows-dev", TAILNET),
                                        ("tailnet addresses", "home-gateway", NAS)):
            items = dict(ITEMS, **{item: {"ip": address}})
            with self.subTest(category=category):
                self.assert_refused(self.build(items=items), category + ": its address is not on the network")

    # HOO-1497: "every target category HOO-781's approved plan names", which include "the router's own pages" and
    # "both Proxmox nodes".
    def test_a_web_port_on_another_of_the_routers_addresses_is_not_its_page(self):
        # The internet side still answers on 443, as a forwarded web listener would.
        self.assert_refused(self.build(closed=[("192.0.2.1", 443)]), "router web page: this computer cannot reach it")
        off = dict(ITEMS, unifi=dict(ITEMS["unifi"], ip="192.0.2.99"))
        self.assert_refused(self.build(items=off), "is not one of the router's addresses")

    def test_a_network_whose_gateway_serves_no_web_page_is_still_saved(self):
        page = {"kind": "router", "address": "198.51.100.1", "port": 443}
        control = dict(page, port=22)
        targets = [control if target == page else target for target in ROUTED["targets"]]
        root, done = self.build(router=routed(targets=targets), closed=[("198.51.100.1", 443)],
                                opened=[["198.51.100.1", 22]])
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn(control, self.saved(root)["targets"])
        self.assertNotIn(page, self.saved(root)["targets"])

    def test_a_router_given_by_name_is_refused_before_it_is_read(self):
        items = dict(ITEMS, unifi=dict(ITEMS["unifi"], ip="localhost"))
        for router in (None, routed()):
            with self.subTest(read=router is None):
                run = self.build(items=items, router=router)
                self.assert_refused(run, "unifi/ip must hold the router's IPv4 address")
                self.assertFalse((run[0] / "router-request.json").exists())

    def test_a_named_machine_at_the_routers_address_is_refused(self):
        items = dict(ITEMS, **{"pve-next": {"host": "198.51.100.1"}})
        self.assert_refused(self.build(items=items, opened=[["198.51.100.1", 22]]),
                            "pve-next: it has the address of the router")

    def test_an_unreadable_ci_address_source_names_k8s_ci_before_any_write(self):
        for source in ('address: "999.0.2.1",\n', ""):
            with self.subTest(source=source):
                self.assert_refused(self.build(ci_source=source), "k8s-ci: its address could not be read")

    def test_one_machine_is_not_counted_as_two_named_ones(self):
        for item, field, address in (("pve-next", "host", PVE_NODE_2), ("truenas", "ip", WINDOWS_DEV)):
            with self.subTest(item=item):
                items = dict(ITEMS, **{item: {field: address}})
                self.assert_refused(self.build(items=items), "of another named machine")

    def test_an_item_1password_will_not_give_names_its_category_and_repeats_nothing(self):
        for item, category, router in (("truenas", "NAS", routed()), ("unifi", "router reading", None)):
            with self.subTest(item=item):
                run = self.build(denied=item, router=router)
                self.assert_refused(run, category + ": 1Password would not give " + item)

    # HOO-1497: "name the category, never its value". A router that lists no storage network is the isolation job's
    # own refusal, reached here through the command's real router reading.
    def test_a_router_without_the_storage_network_is_refused_by_name(self):
        lan = {"name": "Default", "purpose": "corporate", "ip_subnet": "192.0.2.1/24", "ipv6_interface_type": "none"}
        for networks in ([lan], [lan, {"name": "Storage", "purpose": "vlan-only", "enabled": False}]):
            with self.subTest(networks=len(networks)):
                raw = {"networks": networks, "forwards": [], "clients": [], "health": [],
                       "dynamic_forwards_excluded": True}
                self.assert_refused(self.build(router=None, reading=raw), "The storage network is missing")

    def test_a_category_the_router_gives_nothing_for_is_named_and_nothing_is_saved(self):
        no_samples = [target for target in ROUTED["targets"] if target["kind"] != "home" or target == STORAGE_TARGET]
        no_forwards = [target for target in ROUTED["targets"] if target["kind"] != "forward"]
        cases = {
            "home samples": {"router": routed(targets=no_samples)},
            "forwarded TCP ports: the router lists none": {"router": routed(forwards=[], targets=no_forwards)},
            "forwarded TCP ports: this computer cannot reach every one": {"closed": [(WAN, FORWARD)]},
            "k8s-ci": {"closed": [(CI_ADDRESS, 22)]},
        }
        for named, run in cases.items():
            with self.subTest(named=named):
                self.assert_refused(self.build(**run), named)

    def test_no_forwards_is_saved_only_when_said_to_be_meant(self):
        root, done = self.build("--no-forwards", router=routed(forwards=[], targets=[
            target for target in ROUTED["targets"] if target["kind"] != "forward"]))
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(self.saved(root)["forwards"], [])

    def test_the_account_that_holds_home_ops_is_used_for_every_read_and_the_save(self):
        root, done = self.build(holder="work", accounts=["home", "work"])
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        items = [call for call in self.lines(root, "calls") if call["words"][0] == "item"]
        self.assertEqual({call["account"] for call in items}, {"work"})
        self.assertTrue(self.writes(root))

    def test_no_account_with_the_vault_is_an_error(self):
        self.assert_refused(self.build(holder="other", accounts=["home", "work"]), "no 1Password account")

    def test_what_another_program_said_is_not_repeated(self):
        for run in ({"writes": "failed"}, {"router": None, "install_fails": True}):
            with self.subTest(run=run):
                root, done = self.build(**run)
                self.assertEqual(done.returncode, 1, done.stdout)
                self.assertNotRegex(done.stdout + done.stderr, "unavailable")

    def test_success_needs_the_list_read_back_equal(self):
        earlier = dict(ITEMS, **{"windows-ci": {"probe-inventory": "{}", "product-key": "kept"}})
        for writes, items, said in (("dropped", None, "did not read back"), ("altered", None, "did not read back"),
                                    ("dropped", earlier, "did not read back"), ("failed", None, "may or may not hold"),
                                    ("garbled", None, "may or may not hold")):
            with self.subTest(writes=writes, earlier=items is not None):
                root, done = self.build(writes=writes, items=items)
                self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
                self.assertIn(said, done.stdout)
                self.assertIn("unconfirmed", done.stdout)
                self.assertNotIn("Nothing was saved", done.stdout)
                self.assertNotIn("Saved as", done.stdout)


if __name__ == "__main__":
    unittest.main()
