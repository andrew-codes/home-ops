"""The decisions and helper scripts of cluster.yml, without a Proxmox host.

Intent (the captain's words, HOO-529 part form-cluster): the cluster check refuses unless both nodes
run 9.x, the new node has no guests and no corosync.conf, pve-next is standalone or already in the
cluster, the names differ, the clocks agree, the ports reach, each address matches its reservation or
its static setting, the new node has LVM-thin pve/data and pve-next's root password logs in to its
API; the two-votes option gives pve-next quorum_votes 2 with config_version raised.
The facts are what files/pve-cluster-facts.py prints on a node, with the stand-in qm, pct and
pveversion that command needs; the corosync.conf is the file Proxmox VE 9 writes for two nodes.
"""

import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

APP = pathlib.Path(__file__).resolve().parent.parent
DEPLOY = APP / "src" / "deploy"


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CLUSTER = load(DEPLOY / "filter_plugins" / "pve_cluster.py", "pve_cluster")

COROSYNC_TWO_NODES = """logging {
  debug: off
  to_syslog: yes
}

nodelist {
  node {
    name: node-a
    nodeid: 1
    quorum_votes: 1
    ring0_addr: 192.0.2.5
  }
  node {
    name: node-b
    nodeid: 2
    quorum_votes: 1
    ring0_addr: 192.0.2.6
  }
}

quorum {
  provider: corosync_votequorum
}

totem {
  cluster_name: home
  config_version: 2
  interface {
    linknumber: 0
  }
  ip_version: ipv4-6
  link_mode: passive
  secauth: on
  version: 2
}
"""


def facts(name, address, **override):
    base = {
        "hostname": name,
        "pve_manager": "9.3.1",
        "guests": [],
        "corosync": {"present": False, "cluster_name": None, "config_version": None, "nodes": []},
        "epoch": 1_700_000_000.0,
        "bridge": {"method": "dhcp", "address": address, "mac": "aa:bb:cc:00:00:01"},
        "thin_pool": True,
        "fingerprint": "AA:BB",
    }
    base.update(override)
    return base


def settings(**override):
    base = {
        "name": "home",
        "first_host": "192.0.2.5",
        "new_host": "192.0.2.6",
        "reservations": {"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:02"]}},
        "reach": {},
        "corosync_hosts": [],
        "directions": [],
        "tcp_ports": [],
        "witness": None,
        "expected_names": None,
        "storages": None,
        "controller_certs": None,
        "api_peer": True,
        "peer_certs": None,
        "api_login": True,
        "restrict_local_lvm": False,
    }
    base.update(override)
    return base


def pair(first=None, new=None):
    first = first or facts("node-a", "192.0.2.5")
    new = new or facts("node-b", "192.0.2.6", bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
    return first, new


class ClusterProblemTests(unittest.TestCase):
    def problems(self, first=None, new=None, **override):
        first, new = pair(first, new)
        return CLUSTER.pve_cluster_problems(first, new, settings(**override))

    def test_two_deployed_nodes_pass(self):
        self.assertEqual(self.problems(), [])

    def test_a_node_that_is_not_pve_9_is_refused_and_named(self):
        old = facts("node-b", "192.0.2.6", pve_manager="8.4.1", bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(
            self.problems(new=old),
            ["The new node runs pve-manager 8.4.1, not a 9.x release. Both nodes must run Proxmox VE 9."],
        )

    def test_a_guest_on_the_new_node_is_refused_with_its_id(self):
        busy = facts("node-b", "192.0.2.6", guests=[{"type": "lxc", "id": "100"}], bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=busy)
        self.assertIn("holds 1 guest(s) (lxc 100)", problem)

    def test_a_corosync_conf_on_the_new_node_is_accepted_only_as_a_member_of_this_two_node_cluster(self):
        in_cluster = {"present": True, "cluster_name": "home", "config_version": 2, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-b", "address": "192.0.2.6", "votes": 1}]}
        first = facts("node-a", "192.0.2.5", corosync=in_cluster)
        new = facts("node-b", "192.0.2.6", corosync=in_cluster, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(self.problems(first, new), [])
        alone = self.problems(new=new)
        self.assertIn("already has a corosync.conf but pve-next is in no cluster", alone[0])

    def test_a_new_node_in_another_cluster_is_refused(self):
        foreign = {"present": True, "cluster_name": "other", "config_version": 1, "nodes": [{"name": "node-b", "address": "192.0.2.6", "votes": 1}]}
        new = facts("node-b", "192.0.2.6", corosync=foreign, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        problems = self.problems(new=new)
        self.assertIn("pve-next is in no cluster", problems[0])
        self.assertIn("not the two-node cluster", problems[1])

    def test_pve_next_in_a_cluster_of_another_name_is_refused(self):
        other = {"present": True, "cluster_name": "other", "config_version": 1, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}]}
        (problem,) = self.problems(first=facts("node-a", "192.0.2.5", corosync=other))
        self.assertEqual(problem, 'pve-next is already in the cluster "other", not "home".')

    def test_pve_next_already_in_the_named_cluster_passes(self):
        own = {"present": True, "cluster_name": "home", "config_version": 1, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}]}
        self.assertEqual(self.problems(first=facts("node-a", "192.0.2.5", corosync=own)), [])

    def test_equal_names_are_refused_case_insensitively(self):
        same = facts("NODE-A", "192.0.2.6", bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=same)
        self.assertIn("Each node of a cluster needs its own name", problem)

    def test_clocks_apart_by_more_than_five_seconds_are_refused(self):
        late = facts("node-b", "192.0.2.6", epoch=1_700_000_006.0, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=late)
        self.assertIn("differ by 6 seconds", problem)
        near = facts("node-b", "192.0.2.6", epoch=1_700_000_005.0, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(self.problems(new=near), [])

    def test_ports_that_do_not_reach_are_named_per_direction(self):
        reach = {
            "a to b": {"tcp": {"22": True, "8006": False}, "udp": {"expected": [5405, 5406, 5407, 5410], "received": [5405, 5406], "busy": []}},
            "b to a": {"tcp": {"22": True, "8006": True}, "udp": {"expected": [5405], "received": [], "busy": [5405]}},
        }
        self.assertEqual(
            self.problems(reach=reach),
            ["TCP 8006 does not reach from a to b.", "UDP 5407, 5410 does not reach from a to b.", "UDP 5405 does not reach from b to a."],
        )

    # Review finding udp-exemption: a bound port counts only when corosync holds that very socket and
    # shows its link to this sender connected on that very port.
    def test_a_bound_udp_port_counts_only_when_corosync_holds_it_and_shows_its_link_connected_on_that_port(self):
        busy = {"expected": [5405, 5406], "received": [5406], "busy": [5405], "errors": [], "held_by_corosync": [5405], "linked_ports": [5405]}
        self.assertEqual(self.problems(reach={"b to a": {"tcp": {}, "udp": busy}}), [])
        # An unrelated listener on the port is no excuse, however healthy the link is.
        self.assertEqual(
            self.problems(reach={"b to a": {"tcp": {}, "udp": {**busy, "held_by_corosync": []}}}),
            ["UDP 5405 does not reach from b to a."],
        )
        # A connected link on another port says nothing about this busy port.
        self.assertEqual(
            self.problems(reach={"b to a": {"tcp": {}, "udp": {**busy, "linked_ports": [5406]}}}),
            ["UDP 5405 does not reach from b to a."],
        )
        self.assertEqual(
            self.problems(reach={"b to a": {"tcp": {}, "udp": {**busy, "linked_ports": []}}}),
            ["UDP 5405 does not reach from b to a."],
        )

    # Review finding udp-exemption: a receiver that is a cluster of one node has no link to show, so
    # the port corosync holds is excused for it alone, and only if corosync holds it.
    def test_a_one_node_cluster_excuses_the_port_corosync_holds_and_reports_it_unproven(self):
        busy = {"expected": [5405], "received": [], "busy": [5405], "errors": [], "held_by_corosync": [5405], "linked_ports": []}
        self.assertEqual(self.problems(reach={"b to a": {"tcp": {}, "udp": busy}}, single_member=["a"]), [])
        self.assertEqual(
            self.problems(reach={"b to a": {"tcp": {}, "udp": busy}}, single_member=["b"]),
            ["UDP 5405 does not reach from b to a."],
        )
        self.assertEqual(
            self.problems(reach={"b to a": {"tcp": {}, "udp": {**busy, "held_by_corosync": []}}}, single_member=["a"]),
            ["UDP 5405 does not reach from b to a."],
        )
        self.assertEqual(
            CLUSTER.pve_reach_unproven({"b to a": {"udp": busy, "tcp": {}}}, [], ["a"]),
            ["UDP 5405 into a is held by corosync of a cluster of one node, so no link to prove it exists yet; the join proves it."],
        )

    def test_a_listener_that_could_not_bind_for_another_reason_than_use_is_a_problem(self):
        reach = {"b to a": {"tcp": {}, "udp": {"expected": [5405], "received": [], "busy": [], "errors": [5405], "linked_ports": [5405]}}}
        (problem,) = self.problems(reach=reach)
        self.assertIn("UDP 5405 could not be listened on at a", problem)

    # Review finding udp-fail-open: a direction or a port that was never probed is not a pass.
    def test_a_direction_or_tcp_port_that_was_not_probed_is_refused(self):
        both = {"tcp": {"22": True}, "udp": {"expected": [5405], "received": [5405], "busy": [], "errors": []}}
        problems = self.problems(reach={"a to b": both}, directions=["a to b", "b to a"], tcp_ports=[22, 8006])
        self.assertEqual(problems, ["The ports from b to a were not probed.", "TCP 8006 from a to b was not probed."])

    def test_link_state_of_corosync_cfgtool_names_the_ports_of_connected_links_to_the_sender(self):
        two = (
            "nodeid: 2 reachable\n   LINK: 0 udp (192.0.2.5->192.0.2.6:5405) enabled connected mtu: 1397\n"
            "   LINK: 1 udp (192.0.2.5->192.0.2.6:5406) enabled disconnected mtu: 1397\n"
            "nodeid: 3 reachable\n   LINK: 0 udp (192.0.2.5->192.0.2.7:5405) enabled disconnected mtu: 1397\n"
        )
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.6"), [5405])
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.7"), [])
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.8"), [])
        self.assertEqual(CLUSTER.pve_link_ports("nodeid: 2 reachable\n", "192.0.2.6"), [])
        sockets = (
            'UNCONN 0 0 192.0.2.5:5405 0.0.0.0:* users:(("corosync",pid=811,fd=21))\n'
            'UNCONN 0 0 0.0.0.0:5406 0.0.0.0:* users:(("nc",pid=912,fd=3))\n'
        )
        self.assertEqual(CLUSTER.pve_udp_held_by_corosync(sockets, [5405, 5406, 5407]), [5405])

    # Review finding resume-topology: the same short name at another address is another cluster.
    def test_a_node_already_joined_needs_exactly_the_two_named_nodes_at_their_addresses(self):
        def cluster(*members):
            return {"present": True, "cluster_name": "home", "config_version": 2, "nodes": [{"name": n, "address": a, "votes": 1} for n, a in members]}

        both = cluster(("node-a", "192.0.2.5"), ("node-b", "192.0.2.6"))
        new = facts("node-b", "192.0.2.6", corosync=both, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        for wrong in (
            cluster(("node-a", "192.0.2.5"), ("node-b", "192.0.2.77")),
            cluster(("node-a", "192.0.2.5"), ("node-b", "192.0.2.6"), ("node-c", "192.0.2.9")),
            cluster(("node-a", "192.0.2.5")),
        ):
            problems = self.problems(first=facts("node-a", "192.0.2.5", corosync=wrong), new=new)
            self.assertTrue(any("pve-next's cluster lists" in problem for problem in problems), problems)
        stranger = facts("node-b", "192.0.2.6", corosync=cluster(("node-a", "192.0.2.5"), ("node-b", "192.0.2.77")), bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        problems = self.problems(first=facts("node-a", "192.0.2.5", corosync=both), new=stranger)
        self.assertEqual(len(problems), 1)
        self.assertIn("not the two-node cluster", problems[0])

    def test_a_fresh_join_refuses_a_named_cluster_with_unrelated_members(self):
        crowd = {"present": True, "cluster_name": "home", "config_version": 3, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-c", "address": "192.0.2.9", "votes": 1}]}
        (problem,) = self.problems(first=facts("node-a", "192.0.2.5", corosync=crowd))
        self.assertIn("pve-next's cluster lists", problem)

    def test_the_api_peer_must_present_pve_nexts_certificate_before_a_password_counts(self):
        (problem,) = self.problems(api_peer=False, api_login=False)
        self.assertIn("did not present pve-next's certificate", problem)

    def test_the_pbs_witness_must_answer_both_nodes_and_take_pve_nexts_key(self):
        self.assertEqual(self.problems(witness={"tcp": True, "login": True}), [])
        problems = self.problems(witness={"tcp": False, "login": False})
        self.assertEqual(len(problems), 2)

    # Review finding reservation-proof.
    def test_two_reservations_of_one_address_or_an_unreadable_mac_refuse_the_node(self):
        (problem,) = self.problems(reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:02", "aa:bb:cc:00:00:03"]}})
        self.assertIn("ambiguous", problem)
        blind = facts("node-b", "192.0.2.6", bridge={"method": "dhcp", "address": "192.0.2.6", "mac": None})
        (problem,) = self.problems(new=blind)
        self.assertIn("could not be read", problem)

    # Review finding trust-anchor: each node's API certificate is also compared from the other node.
    def test_a_node_whose_api_certificate_differs_from_the_other_nodes_view_is_refused(self):
        self.assertEqual(self.problems(peer_certs={"192.0.2.5": True, "192.0.2.6": True}), [])
        (problem,) = self.problems(peer_certs={"192.0.2.5": True, "192.0.2.6": False})
        self.assertIn("The new node's API certificate, seen from the other node", problem)

    # Review finding udp-exemption: a busy port on a cluster node is reported, not hidden.
    def test_a_busy_udp_port_judged_by_the_link_state_is_reported_as_not_probed(self):
        reach = {"a to b": {"udp": {"expected": [5405, 5406], "received": [5406], "busy": [5405], "held_by_corosync": [5405], "linked_ports": [5405]}, "tcp": {}}}
        self.assertEqual(
            CLUSTER.pve_reach_unproven(reach, ["b"]),
            ["UDP 5405 into b is held by corosync and was not probed; corosync shows the link on that port connected."],
        )
        reach["a to b"]["udp"]["linked_ports"] = []
        self.assertEqual(CLUSTER.pve_reach_unproven(reach, ["b"]), [])

    # Review finding break-evidence: the PBS port counts as open only when both nodes' probes ran and passed.
    def test_the_witness_port_is_open_only_when_both_nodes_reached_it(self):
        ok, closed = {"failed": False}, {"failed": True}
        self.assertTrue(CLUSTER.pve_all_reached([ok, ok], 2))
        self.assertFalse(CLUSTER.pve_all_reached([ok, closed], 2))
        self.assertFalse(CLUSTER.pve_all_reached([closed, ok], 2))
        self.assertFalse(CLUSTER.pve_all_reached([ok, {"unreachable": True}], 2))
        self.assertFalse(CLUSTER.pve_all_reached([ok], 2))
        self.assertFalse(CLUSTER.pve_all_reached([], 2))

    # Review finding witness-readiness: setup is decided from the configuration and from each node's own state.
    def test_the_qdevice_is_set_up_kept_or_refused_from_configuration_and_both_nodes(self):
        conf = "quorum {\n  provider: corosync_votequorum\n  device {\n    model: net\n    net {\n      host: 192.0.2.50\n    }\n  }\n}\n"
        ours = "QNetd host:\t192.0.2.50:5403\nState:\t\tConnected\n"
        down = "QNetd host:\t192.0.2.50:5403\nState:\t\tDisconnected\n"
        plan = lambda config, *nodes: CLUSTER.pve_qdevice_plan(config, list(nodes), "192.0.2.50", 5403)["action"]
        bare = "quorum {\n  provider: corosync_votequorum\n}\n"
        self.assertEqual(plan(bare, "", ""), "setup")
        self.assertEqual(plan(conf, ours, ours), "keep")
        # One flag or one node is not enough in either direction.
        self.assertEqual(plan(bare, ours, ours), "refuse")
        self.assertEqual(plan(conf, ours, ""), "refuse")
        self.assertEqual(plan(conf, ours, down), "refuse")
        self.assertEqual(plan(conf, "", ""), "refuse")
        self.assertEqual(plan(conf.replace("192.0.2.50", "192.0.2.99"), ours, ours), "refuse")

    # Review finding storage-resume: the kept snapshot decides what is put back and what conflicts.
    def test_the_new_nodes_kept_storages_are_restored_or_refused_by_name_and_path(self):
        own = [
            {"storage": "local", "type": "dir", "path": "/var/lib/vz"},
            {"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images"},
            {"storage": "tank", "type": "zfspool"},
        ]
        now = [{"storage": "local", "type": "dir", "path": "/var/lib/vz"}, {"storage": "local-lvm", "type": "lvmthin"}]
        self.assertEqual(CLUSTER.pve_storages_to_restore(own, now), [own[1]])
        self.assertEqual(CLUSTER.pve_storages_lost(own, now), [own[2]])
        self.assertEqual(CLUSTER.pve_storage_conflicts(own, now), [])
        clash = [{"storage": "scratch", "type": "dir", "path": "/elsewhere"}] + now
        (problem,) = CLUSTER.pve_storage_conflicts(own, clash)
        self.assertIn("storage scratch that is not the new node's own", problem)
        self.assertTrue(CLUSTER.pve_storage_list_ok(json.dumps(own)))
        for text in ("", "{}", "[1]", '[{"storage": "a"}]'):
            self.assertFalse(CLUSTER.pve_storage_list_ok(text))

    # Review finding non-thin storage: a storage of the cluster must be usable on the new node and the same in content.
    def test_a_cluster_storage_that_leaves_the_new_node_out_or_differs_in_content_is_another_storage(self):
        own = [{"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images,rootdir"}]
        same = [{"storage": "scratch", "type": "dir", "path": "/scratch", "content": "rootdir,images", "nodes": "node-b,node-c"}]
        self.assertEqual(CLUSTER.pve_storage_conflicts(own, same, "node-b"), [])
        (excluded,) = CLUSTER.pve_storage_conflicts(own, [{**same[0], "nodes": "node-a"}], "node-b")
        self.assertIn("leaves the new node out", excluded)
        (content,) = CLUSTER.pve_storage_conflicts(own, [{**same[0], "content": "iso"}], "node-b")
        self.assertIn("not the new node's own", content)

    # Review finding non-thin storage: every supported setting is put back, compared and read back; an unknown one is refused.
    def test_an_own_storage_keeps_every_setting_it_had_and_one_that_cannot_be_kept_is_refused(self):
        entry = {"storage": "scratch", "type": "dir", "path": "/scratch", "content": "images", "is_mountpoint": "1", "content-dirs": "images=photos", "disable": 1, "digest": "abc"}
        self.assertEqual(
            CLUSTER.pve_storage_add_args(entry, "node-b"),
            ["pvesm", "add", "dir", "scratch", "--path", "/scratch", "--content", "images", "--content-dirs", "images=photos", "--is_mountpoint", "1", "--disable", "1", "--nodes", "node-b"],
        )
        self.assertEqual(CLUSTER.pve_storages_unrepresentable([entry]), [])
        (refused,) = CLUSTER.pve_storages_unrepresentable([{**entry, "future-setting": "x"}])
        self.assertIn("setting future-setting", refused)
        back = {**entry, "nodes": "node-b"}
        self.assertEqual(CLUSTER.pve_storages_back_problems([entry], [back], "node-b"), [])
        (mount,) = CLUSTER.pve_storages_back_problems([entry], [{**back, "is_mountpoint": "0"}], "node-b")
        self.assertIn("differing in is_mountpoint", mount)
        (missing,) = CLUSTER.pve_storages_back_problems([entry], [], "node-b")
        self.assertIn("storage scratch is not in the cluster after it was put back", missing)
        self.assertEqual(CLUSTER.pve_storages_expected_active([entry, {**entry, "storage": "on", "disable": 0}]), ["on"])

    def test_the_storages_of_a_node_without_a_thin_pool_are_judged_before_anything_is_written(self):
        nothin = facts("node-b", "192.0.2.6", thin_pool=False, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        first = [{"storage": "local", "type": "dir", "path": "/var/lib/vz"}, {"storage": "scratch", "type": "nfs"}]
        own = [{"storage": "local", "type": "dir", "path": "/var/lib/vz"}, {"storage": "scratch", "type": "dir", "path": "/scratch"}]
        ready = {"first": json.dumps(first), "new": json.dumps(own)}
        (conflict,) = self.problems(new=nothin, restrict_local_lvm=True, storages=ready)
        self.assertIn("storage scratch that is not the new node's own", conflict)
        (unreadable,) = self.problems(new=nothin, restrict_local_lvm=True, storages={**ready, "new": "pvesh: failed"})
        self.assertIn("could not be read", unreadable)
        (unsupported,) = self.problems(new=nothin, restrict_local_lvm=True, storages={"first": "[]", "new": json.dumps([{"storage": "tank", "type": "zfspool"}])})
        self.assertIn("cannot be put back after the join", unsupported)

    # Review finding join recovery: output that is not the helper's JSON is a fixed reason, not a template error.
    def test_the_join_result_is_the_helpers_message_or_a_fixed_reason(self):
        self.assertEqual(CLUSTER.pve_join_result('{"ok": true, "message": "joined"}', 0), {"ok": True, "message": "joined"})
        for text in ("", "Traceback (most recent call last)", "[]", '{"ok": "yes"}'):
            result = CLUSTER.pve_join_result(text, 1)
            self.assertFalse(result["ok"])
            self.assertIn("returned nothing usable (status 1)", result["message"])

    # Review finding storage-probe-errors.
    def test_active_storages_come_only_from_a_json_list(self):
        self.assertEqual(CLUSTER.pve_active_storages('[{"storage": "a", "active": 1}, {"storage": "b", "active": 0}]'), ["a"])
        for text in ("", "pvesh: connection refused", "{}", "null"):
            self.assertEqual(CLUSTER.pve_active_storages(text), [])

    def test_a_dhcp_address_without_a_reservation_is_refused(self):
        (problem,) = self.problems(reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}})
        self.assertIn("no DHCP reservation", problem)
        self.assertIn("unifi:node-address-apply", problem)

    def test_a_reservation_for_another_mac_is_refused(self):
        (problem,) = self.problems(reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:99"]}})
        self.assertIn("reserves the address", problem)

    def test_a_dhcp_lease_that_is_not_the_1password_address_is_refused(self):
        moved = facts("node-b", "192.0.2.77", bridge={"method": "dhcp", "address": "192.0.2.77", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=moved)
        self.assertIn("192.0.2.77 from DHCP", problem)

    def test_a_static_address_needs_no_reservation_but_must_match(self):
        static = facts("node-b", "192.0.2.6", bridge={"method": "static", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(self.problems(new=static, reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}}), [])
        wrong = facts("node-b", "192.0.2.6", bridge={"method": "static", "address": "192.0.2.60", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=wrong)
        self.assertIn("static address 192.0.2.60", problem)

    def test_a_node_without_lvm_thin_data_is_refused_unless_local_lvm_is_restricted(self):
        flat = facts("node-b", "192.0.2.6", thin_pool=False, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=flat)
        self.assertIn("no LVM-thin pool pve/data", problem)
        self.assertIn("Restrict local-lvm to pve-next", problem)
        self.assertEqual(self.problems(new=flat, restrict_local_lvm=True), [])

    def test_a_root_password_that_does_not_log_in_is_refused(self):
        (problem,) = self.problems(api_login=False)
        self.assertEqual(problem, "pve-next's root password from 1Password did not log in to its API.")

    def test_every_problem_is_listed_not_only_the_first(self):
        busy = facts("node-b", "192.0.2.6", pve_manager="8.0.0", guests=[{"type": "qemu", "id": "1"}], bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(len(self.problems(new=busy, api_login=False)), 3)


class PvecmStatusTests(unittest.TestCase):
    QDEVICE = """Cluster information
-------------------
Name:             home
Config Version:   3
Transport:        knet
Secure auth:      on

Quorum information
------------------
Date:             Tue Dec 22 14:02:11 2026
Quorum provider:  corosync_votequorum
Nodes:            2
Node ID:          0x00000001
Ring ID:          1.1c
Quorate:          Yes

Votequorum information
----------------------
Expected votes:   3
Highest expected: 3
Total votes:      3
Quorum:           2
Flags:            Quorate Qdevice
"""

    def test_reads_three_votes_with_the_qdevice(self):
        self.assertEqual(
            CLUSTER.pvecm_status(self.QDEVICE),
            {"expected": 3, "total": 3, "nodes": 2, "flags": ["Quorate", "Qdevice"], "quorate": True, "cluster_name": "home"},
        )

    def test_a_node_that_lost_quorum_is_not_quorate(self):
        text = self.QDEVICE.replace("Flags:            Quorate Qdevice", "Flags:            Activity blocked").replace("Quorate:          Yes", "Quorate:          No")
        self.assertFalse(CLUSTER.pvecm_status(text)["quorate"])


STUB = f"""#!{sys.executable}
import json, os, sys
argv = sys.argv[1:]
name = os.path.basename(sys.argv[0])
answers = json.load(open(os.environ["STUB_ANSWERS"]))
for length in range(len(argv), -1, -1):
    answer = answers.get(" ".join([name] + argv[:length]))
    if answer is not None:
        break
answer = answer or {{}}
sys.stdout.write(answer.get("stdout", ""))
sys.exit(answer.get("rc", 0))
"""


class FactsScriptTests(unittest.TestCase):
    """files/pve-cluster-facts.py on a fake tree with stand-in commands."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.root = pathlib.Path(self.dir.name)
        (self.root / "bin").mkdir()
        self.answers = {
            "pveversion": {"stdout": "pve-manager/9.3.1/2a7f6e0d1c (running kernel: 6.17.2-1-pve)\n"},
            "hostname -s": {"stdout": "node-b\n"},
            "qm list": {"stdout": "      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID\n"},
            "pct list": {"stdout": "VMID       Status     Lock         Name\n"},
            "lvs": {"stdout": "  pve,data,twi-a-tz--\n  pve,root,-wi-ao----\n  pve,swap,-wi-ao----\n"},
            "ip": {"stdout": json.dumps([{"ifname": "vmbr0", "addr_info": [{"family": "inet", "local": "192.0.2.6", "prefixlen": 24}]}])},
        }
        for command in ("pveversion", "hostname", "qm", "pct", "lvs", "ip"):
            stub = self.root / "bin" / command
            stub.write_text(STUB)
            stub.chmod(0o755)
        (self.root / "interfaces").write_text("auto lo\niface lo inet loopback\n\niface nic0 inet manual\n\nauto vmbr0\niface vmbr0 inet dhcp\n\tbridge-ports nic0\n\tbridge-stp off\n")
        (self.root / "net" / "vmbr0").mkdir(parents=True)
        (self.root / "net" / "vmbr0" / "address").write_text("AA:BB:CC:00:00:02\n")
        self.corosync = self.root / "corosync.conf"

    def read(self):
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        env = dict(os.environ, PATH=f"{self.root / 'bin'}:{os.environ['PATH']}", STUB_ANSWERS=str(self.root / "answers.json"))
        result = subprocess.run(
            [sys.executable, "-I", str(DEPLOY / "files" / "pve-cluster-facts.py"),
             "--corosync", str(self.corosync), "--interfaces", str(self.root / "interfaces"),
             "--net-root", str(self.root / "net"), "--cert", str(self.root / "missing.pem")],
            env=env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_an_empty_standalone_node(self):
        read = self.read()
        self.assertEqual(
            {key: read[key] for key in ("hostname", "pve_manager", "guests", "corosync", "bridge", "thin_pool")},
            {
                "hostname": "node-b",
                "pve_manager": "9.3.1",
                "guests": [],
                "corosync": {"present": False, "cluster_name": None, "config_version": None, "nodes": []},
                "bridge": {"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"},
                "thin_pool": True,
            },
        )

    def test_guests_of_both_kinds_are_listed(self):
        self.answers["qm list"]["stdout"] += "       120 k8s-main             running    16384             128.00 4242\n"
        self.answers["pct list"]["stdout"] += "20130      running                 pihole-1\n"
        self.assertEqual(self.read()["guests"], [{"type": "qemu", "id": "120"}, {"type": "lxc", "id": "20130"}])

    def test_a_guest_list_that_cannot_be_read_stops_instead_of_reporting_none(self):
        self.answers["qm list"]["rc"] = 2
        (self.root / "answers.json").write_text(json.dumps(self.answers))
        env = dict(os.environ, PATH=f"{self.root / 'bin'}:{os.environ['PATH']}", STUB_ANSWERS=str(self.root / "answers.json"))
        result = subprocess.run([sys.executable, "-I", str(DEPLOY / "files" / "pve-cluster-facts.py"), "--corosync", str(self.corosync)], env=env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)

    def test_a_node_in_a_cluster_reports_its_name_and_members(self):
        self.corosync.write_text(COROSYNC_TWO_NODES)
        self.assertEqual(
            self.read()["corosync"],
            {
                "present": True,
                "cluster_name": "home",
                "config_version": 2,
                "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-b", "address": "192.0.2.6", "votes": 1}],
            },
        )

    def test_a_volume_group_without_a_thin_pool_is_not_one(self):
        self.answers["lvs"]["stdout"] = "  pve,data,-wi-ao----\n  pve,root,-wi-ao----\n"
        self.assertFalse(self.read()["thin_pool"])


class VotesScriptTests(unittest.TestCase):
    """files/pve-corosync-votes.py: pve-next gets two votes and config_version rises by one."""

    def run_script(self, path, node="node-a", votes=2):
        return subprocess.run(
            [sys.executable, "-I", str(DEPLOY / "files" / "pve-corosync-votes.py"), "--file", str(path), "--node", node, "--votes", str(votes)],
            capture_output=True, text=True,
        )

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.file = pathlib.Path(self.dir.name) / "corosync.conf"
        self.file.write_text(COROSYNC_TWO_NODES)

    def test_gives_the_named_node_two_votes_and_raises_the_config_version(self):
        result = self.run_script(self.file)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "changed"))
        self.assertEqual(self.file.read_text(), COROSYNC_TWO_NODES.replace("quorum_votes: 1\n    ring0_addr: 192.0.2.5", "quorum_votes: 2\n    ring0_addr: 192.0.2.5").replace("config_version: 2", "config_version: 3"))
        self.assertFalse(pathlib.Path(str(self.file) + ".new").exists())

    def test_a_node_that_has_the_votes_is_left_alone(self):
        self.run_script(self.file)
        first = self.file.read_text()
        result = self.run_script(self.file)
        self.assertEqual((result.stdout.strip(), self.file.read_text()), ("unchanged", first))

    def test_an_unknown_node_changes_nothing(self):
        result = self.run_script(self.file, node="node-z")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.file.read_text(), COROSYNC_TWO_NODES)


class UdpProbeTests(unittest.TestCase):
    def test_a_token_sent_to_the_listener_arrives_on_every_port_and_a_bound_port_is_reported_busy(self):
        import socket

        busy = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        busy.bind(("127.0.0.1", 0))
        busy_port = busy.getsockname()[1]
        self.addCleanup(busy.close)
        free = []
        for _ in range(2):
            probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            probe.bind(("127.0.0.1", 0))
            free.append(probe)
        ports = sorted(sock.getsockname()[1] for sock in free)
        for sock in free:
            sock.close()
        script = str(DEPLOY / "files" / "pve-udp-probe.py")
        spec = [",".join(map(str, ports))]
        listen = subprocess.Popen(
            [sys.executable, "-I", script, "listen", "--ports", f"{ports[0]}", "--token", "t", "--seconds", "5", "--bind", "127.0.0.1"],
            stdout=subprocess.PIPE, text=True,
        )
        import time

        time.sleep(0.5)
        subprocess.run([sys.executable, "-I", script, "send", "--host", "127.0.0.1", "--ports", f"{ports[0]}", "--token", "t", "--repeat", "2", "--pause", "0.1"], check=True)
        out, _ = listen.communicate(timeout=10)
        self.assertEqual(json.loads(out), {"received": [ports[0]], "busy": [], "errors": [], "bound": [ports[0]]})
        taken = subprocess.run(
            [sys.executable, "-I", script, "listen", "--ports", str(busy_port), "--token", "t", "--seconds", "1", "--bind", "127.0.0.1"],
            capture_output=True, text=True,
        )
        self.assertEqual(json.loads(taken.stdout)["busy"], [busy_port])
        # Review finding udp-fail-open: an address this node does not have is an error, never "busy".
        unbindable = subprocess.run(
            [sys.executable, "-I", script, "listen", "--ports", str(busy_port), "--token", "t", "--seconds", "1", "--bind", "192.0.2.77"],
            capture_output=True, text=True,
        )
        self.assertEqual(json.loads(unbindable.stdout)["errors"], [busy_port])
        self.assertEqual(json.loads(unbindable.stdout)["busy"], [])


if __name__ == "__main__":
    unittest.main()
