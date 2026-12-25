"""The decisions and helper scripts of cluster.yml, without a Proxmox host.

Intent (the captain's words, HOO-529 part form-cluster): the cluster check refuses unless both nodes
run 9.x, the new node has no guests and no corosync.conf, pve-next is standalone or already in the
cluster, the names differ, the clocks agree, the ports reach, each address is the DHCP address its reservation holds, the new node has LVM-thin pve/data and pve-next's root password logs in to its
API, and the PBS VM shows both nodes the key saved for it.
The facts are what files/pve-cluster-facts.py prints on a node, with the stand-in qm, pct and
pveversion that command needs; the corosync.conf is the file Proxmox VE 9 writes for two nodes.
"""

import base64
import hashlib
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

import leftovers

leftovers.begin()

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


# What `pvesh get /storage --output-format json` shows on a fresh installation.
LOCAL = {"storage": "local", "type": "dir", "path": "/var/lib/vz", "content": "iso,vztmpl,backup", "digest": "d1"}
LOCAL_LVM = {"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data", "content": "rootdir,images", "digest": "d1"}
NO_WITNESS = {"status": "absent", "endpoint": None, "state": None, "store": False}
ENDPOINT = "192.0.2.50:5403"
CONNECTED = {"status": "running", "endpoint": ENDPOINT, "state": "Connected", "store": True}
# The PBS VM as pbs:deploy-qdevice leaves it.
READY_WITNESS = {"endpoint": ENDPOINT, "keys_agree": True, "closed_from": [], "login": True, "login_error": "", "service": True, "root_keys": True}


def facts(name, address, **override):
    base = {
        "hostname": name,
        "pve_manager": "9.3.1",
        "guests": [],
        "corosync": {"present": False, "cluster_name": None, "config_version": None, "runtime_link_ports": None, "nodes": []},
        "epoch": 1_700_000_000.0,
        "bridge": {"method": "dhcp", "address": address, "mac": "aa:bb:cc:00:00:01"},
        "thin_pool": True,
        "fingerprint": "AA:BB",
        "storages": [LOCAL, LOCAL_LVM],
        "baseline": True,
        "qdevice": NO_WITNESS,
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
        "directions": [],
        "tcp_ports": [],
        "udp_expected": list(range(5405, 5413)),
        "witness": None,
        "expected_names": None,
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

    # Only a join replaces /etc/pve, so a guest of a node that joined is no reason to refuse the next run.
    def test_a_guest_on_the_new_node_is_accepted_once_it_is_a_member(self):
        member = in_cluster("node-a", "node-b")
        guest = [{"type": "qemu", "id": "120"}]
        self.assertEqual(self.problems(node_a(corosync=member), node_b(corosync=member, guests=guest)), [])
        half = self.problems(node_a(corosync=in_cluster("node-a")), node_b(guests=guest))
        self.assertIn("holds 1 guest(s) (qemu 120)", half[0])

    def test_a_corosync_conf_on_the_new_node_is_accepted_only_as_a_member_of_this_two_node_cluster(self):
        in_cluster = {"present": True, "cluster_name": "home", "config_version": 2, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-b", "address": "192.0.2.6", "votes": 1}]}
        first = facts("node-a", "192.0.2.5", corosync=in_cluster)
        new = facts("node-b", "192.0.2.6", corosync=in_cluster, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(self.problems(first, new), [])
        alone = self.problems(new=new)
        # Review finding preflight-scope-leftovers: it names the membership it found and advises no separation.
        self.assertIn("lists node-a at 192.0.2.5, node-b at 192.0.2.6, but pve-next is in no cluster", alone[0])
        self.assertNotIn("separate", " ".join(alone).lower())

    def test_a_new_node_in_another_cluster_is_refused(self):
        foreign = {"present": True, "cluster_name": "other", "config_version": 1, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": [{"name": "node-b", "address": "192.0.2.6", "votes": 1}]}
        new = facts("node-b", "192.0.2.6", corosync=foreign, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        problems = self.problems(new=new)
        self.assertIn("pve-next is in no cluster", problems[0])
        self.assertIn("not the two-node cluster", problems[1])

    def test_pve_next_in_a_cluster_of_another_name_is_refused(self):
        other = {"present": True, "cluster_name": "other", "config_version": 1, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}]}
        (problem,) = self.problems(first=facts("node-a", "192.0.2.5", corosync=other))
        self.assertEqual(problem, 'pve-next is already in the cluster "other", not "home".')

    def test_pve_next_already_in_the_named_cluster_passes(self):
        own = {"present": True, "cluster_name": "home", "config_version": 1, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}]}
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
            CLUSTER.pve_reach_unproven({"b to a": {"udp": busy, "tcp": {}}}, ["a"]),
            ["UDP 5405 into a is held by corosync of a cluster of one node, so no link to prove it exists yet and it was not probed."],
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

    def test_link_state_of_corosync_cfgtool_names_the_ports_of_connected_links_from_the_receiver_to_the_sender(self):
        two = (
            "nodeid: 2 reachable\n   LINK: 0 udp (192.0.2.5->192.0.2.6) enabled connected mtu: 1397\n"
            "   LINK: 1 udp (192.0.2.5->192.0.2.6) enabled disconnected mtu: 1397\n"
            "nodeid: 3 reachable\n   LINK: 0 udp (192.0.2.5->192.0.2.7) enabled disconnected mtu: 1397\n"
        )
        mapping = {"0": 5405, "1": 5406}
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.6", "192.0.2.5", mapping), [5405])
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.7", "192.0.2.5", mapping), [])
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.8", "192.0.2.5", mapping), [])
        # A link that leaves from another local address is not the receiver's link.
        self.assertEqual(CLUSTER.pve_link_ports(two, "192.0.2.6", "192.0.2.99", mapping), [])
        self.assertEqual(CLUSTER.pve_link_ports("nodeid: 2 reachable\n", "192.0.2.6", "192.0.2.5", mapping), [])

    # Review finding udp-cluster-host-exemption: a link's port is the one corosync.conf gives it.
    def test_a_connected_link_has_the_port_the_receivers_corosync_conf_gives_it(self):
        line = "nodeid: 2 reachable\n   LINK: 0 udp (192.0.2.5->192.0.2.6) enabled connected mtu: 1397\n"
        self.assertEqual(CLUSTER.pve_link_ports(line, "192.0.2.6", "192.0.2.5", {"0": 5500}), [5500])
        self.assertEqual(CLUSTER.pve_link_ports(line, "192.0.2.6", "192.0.2.5", {"1": 5406}), [])
        self.assertEqual(CLUSTER.pve_link_ports(line, "192.0.2.6", "192.0.2.5", {}), [])

    def test_a_corosync_port_the_check_does_not_probe_is_refused_for_either_node(self):
        def member(ports):
            return {"present": True, "cluster_name": "home", "config_version": 2, "link_ports": ports, "runtime_link_ports": ports,
                    "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-b", "address": "192.0.2.6", "votes": 1}]}

        for placed, wrong in (("first", "pve-next"), ("new", "The new node")):
            for ports, expected in (({"0": 5500}, "UDP 5500"), ({"0": 5405, "1": 5413}, "UDP 5413"), ({}, "names no link")):
                first = facts("node-a", "192.0.2.5", corosync=member(ports if placed == "first" else {"0": 5405}))
                new = facts("node-b", "192.0.2.6", corosync=member(ports if placed == "new" else {"0": 5405}),
                            bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
                found = CLUSTER.pve_cluster_problems(first, new, settings(udp_expected=list(range(5405, 5413))))
                self.assertEqual([p for p in found if wrong in p and expected in p].__len__(), 1, (placed, ports, found))

    # HOO-612 finding udp-cluster-host-exemption: a file that differs from the running daemon, or a daemon that does not answer, is refused.
    def test_corosync_ports_that_the_running_daemon_does_not_confirm_are_refused_for_either_node(self):
        def member(file, running):
            return {"present": True, "cluster_name": "home", "config_version": 2, "link_ports": file, "runtime_link_ports": running,
                    "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-b", "address": "192.0.2.6", "votes": 1}]}

        agreed = member({"0": 5405}, {"0": 5405})
        for placed, wrong in (("first", "pve-next"), ("new", "The new node")):
            for file, running, expected in (
                ({"0": 5405}, {"0": 5406}, "running corosync uses link 0 on UDP 5406"),
                ({"0": 5405}, {"0": 5405, "1": 5406}, "running corosync uses link 0 on UDP 5405, link 1 on UDP 5406"),
                ({"0": 5405}, None, "did not report the UDP ports"),
            ):
                first = facts("node-a", "192.0.2.5", corosync=member(file, running) if placed == "first" else agreed)
                new = facts("node-b", "192.0.2.6", corosync=member(file, running) if placed == "new" else agreed,
                            bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
                found = CLUSTER.pve_cluster_problems(first, new, settings())
                self.assertEqual(len([p for p in found if wrong in p and expected in p]), 1, (placed, file, running, found))

    def test_a_busy_port_is_corosyncs_only_on_the_receivers_address(self):
        sockets = (
            'UNCONN 0 0 192.0.2.5:5405 0.0.0.0:* users:(("corosync",pid=811,fd=21))\n'
            'UNCONN 0 0 0.0.0.0:5406 0.0.0.0:* users:(("nc",pid=912,fd=3))\n'
            'UNCONN 0 0 198.51.100.9:5407 0.0.0.0:* users:(("corosync",pid=811,fd=22))\n'
            'UNCONN 0 0 0.0.0.0:5408 0.0.0.0:* users:(("corosync",pid=811,fd=23))\n'
            'UNCONN 0 0 [::]:5409 [::]:* users:(("corosync",pid=811,fd=24))\n'
            'UNCONN 0 0 *:5410 *:* users:(("corosync",pid=811,fd=25))\n'
        )
        # [::] is not shown to cover the IPv4 address, `*` and 0.0.0.0 are.
        self.assertEqual(CLUSTER.pve_udp_held_by_corosync(sockets, range(5405, 5411), "192.0.2.5"), [5405, 5408, 5410])
        self.assertEqual(CLUSTER.pve_udp_held_by_corosync(sockets, range(5405, 5411), "2001:db8::5"), [])

    # Review finding resume-topology: the same short name at another address is another cluster.
    def test_a_node_already_joined_needs_exactly_the_two_named_nodes_at_their_addresses(self):
        def cluster(*members):
            return {"present": True, "cluster_name": "home", "config_version": 2, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": [{"name": n, "address": a, "votes": 1} for n, a in members]}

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
        crowd = {"present": True, "cluster_name": "home", "config_version": 3, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-c", "address": "192.0.2.9", "votes": 1}]}
        (problem,) = self.problems(first=facts("node-a", "192.0.2.5", corosync=crowd))
        self.assertIn("pve-next's cluster lists", problem)

    def test_the_api_peer_must_present_pve_nexts_certificate_before_a_password_counts(self):
        (problem,) = self.problems(api_peer=False, api_login=False)
        self.assertIn("did not present pve-next's certificate", problem)


    # HOO-612 choice "Pin three verified keys": the PBS VM is the machine whose key was verified.
    def test_the_pbs_vm_must_show_the_verified_key_to_both_nodes(self):
        self.assertEqual(self.problems(witness=READY_WITNESS), [])
        (problem,) = self.problems(witness=dict(READY_WITNESS, keys_agree=False, login=False, service=False, root_keys=False))
        self.assertIn("pbs/ssh-host-key", problem)

    # HOO-612 finding pbs-preflight-authentication: only a completed, pinned key exchange from each distinct node counts.
    def test_only_a_pinned_key_exchange_that_ended_in_denied_authentication_verifies_the_pbs_vm(self):
        blob = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + bytes(range(32))
        pinned = "ssh-ed25519 " + base64.b64encode(blob).decode()
        fingerprint = "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")
        exchange = (
            "debug1: Server host key: ssh-ed25519 %s\ndebug1: Host '192.0.2.50' is known and matches the ED25519 host key.\n"
            "debug1: SSH2_MSG_NEWKEYS received\ndebug1: SSH2_MSG_SERVICE_ACCEPT received\n"
            "root@192.0.2.50: Permission denied (publickey,password).\n" % fingerprint
        )
        ok = lambda host: {"item": host, "rc": 255, "stderr": exchange}
        hosts = ["a", "b"]
        self.assertTrue(CLUSTER.pve_pinned_handshake([ok("a"), ok("b")], pinned, hosts))
        # Denied before any exchange: the same words, none of the evidence.
        early = {"item": "b", "rc": 255, "stderr": "root@192.0.2.50: Permission denied (publickey,password).\n"}
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), early], pinned, hosts))
        # HOO-612 finding pbs-preflight-authentication: OpenSSH logs the match before it verifies the
        # exchange signature, so a match followed by a refusal, with no completed exchange, proves nothing.
        unfinished = lambda cut: {"item": "b", "rc": 255, "stderr": exchange.replace("debug1: SSH2_MSG_NEWKEYS received\ndebug1: SSH2_MSG_SERVICE_ACCEPT received\n", cut)}
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), unfinished("")], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), unfinished("debug1: SSH2_MSG_NEWKEYS received\n")], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), unfinished("debug1: SSH2_MSG_SERVICE_ACCEPT received\ndebug1: SSH2_MSG_NEWKEYS received\n")], pinned, hosts))
        # Another key's fingerprint, a wrong key, a timeout, a missing or duplicated node, one node standing for both.
        other = {"item": "b", "rc": 255, "stderr": exchange.replace(fingerprint, "SHA256:other")}
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), other], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), {"item": "b", "rc": 255, "stderr": "Host key verification failed.\n"}], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), {"item": "b", "rc": 255, "stderr": "ssh: connect to host 192.0.2.50 port 22: Connection timed out\n"}], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a")], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), ok("a")], pinned, hosts))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), ok("a")], pinned, ["a", "a"]))
        self.assertFalse(CLUSTER.pve_pinned_handshake([ok("a"), ok("b")], "not a key", hosts))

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
            CLUSTER.pve_reach_unproven(reach),
            ["UDP 5405 into b is held by corosync and was not probed; corosync shows the link on that port connected."],
        )
        reach["a to b"]["udp"]["linked_ports"] = []
        self.assertEqual(CLUSTER.pve_reach_unproven(reach), [])


    def test_a_dhcp_address_without_a_reservation_is_refused(self):
        (problem,) = self.problems(reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}})
        self.assertIn("no DHCP reservation", problem)
        self.assertIn("Run yarn nx run unifi:node-address-apply.", problem)

    def test_a_reservation_for_another_mac_is_refused(self):
        (problem,) = self.problems(reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:99"]}})
        self.assertIn("reserves the address", problem)

    def test_a_dhcp_lease_that_is_not_the_1password_address_is_refused(self):
        moved = facts("node-b", "192.0.2.77", bridge={"method": "dhcp", "address": "192.0.2.77", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=moved)
        self.assertIn("192.0.2.77 from DHCP", problem)

    # HOO-529 chose DHCP with a router reservation for each node; HOO-612 finding dhcp-both-reservations.
    def test_a_static_address_is_refused_even_when_it_matches_and_a_reservation_exists(self):
        static = facts("node-b", "192.0.2.6", bridge={"method": "static", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=static, reservations={"192.0.2.5": {"macs": ["aa:bb:cc:00:00:01"]}, "192.0.2.6": {"macs": ["aa:bb:cc:00:00:02"]}})
        self.assertIn("has the static address 192.0.2.6", problem)
        self.assertIn("DHCP with a router reservation", problem)

    def test_a_node_without_lvm_thin_data_is_refused_unless_local_lvm_is_restricted(self):
        flat = facts("node-b", "192.0.2.6", thin_pool=False, bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        (problem,) = self.problems(new=flat)
        self.assertIn("no LVM-thin pool pve/data", problem)
        self.assertIn("PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed", problem)
        self.assertEqual(self.problems(new=flat, restrict_local_lvm=True), [])

    def test_a_root_password_that_does_not_log_in_is_refused(self):
        (problem,) = self.problems(api_login=False)
        self.assertEqual(problem, "pve-next's root password from 1Password did not log in to its API.")

    def test_every_problem_is_listed_not_only_the_first(self):
        busy = facts("node-b", "192.0.2.6", pve_manager="8.0.0", guests=[{"type": "qemu", "id": "1"}], bridge={"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"})
        self.assertEqual(len(self.problems(new=busy, api_login=False)), 3)


def node_a(**override):
    return facts("node-a", "192.0.2.5", **override)


def node_b(**override):
    return facts("node-b", "192.0.2.6", **dict({"bridge": {"method": "dhcp", "address": "192.0.2.6", "mac": "aa:bb:cc:00:00:02"}}, **override))


def in_cluster(*names, device=None):
    nodes = [{"name": name, "address": {"node-a": "192.0.2.5", "node-b": "192.0.2.6"}[name], "votes": 1} for name in names]
    return {"present": True, "cluster_name": "home", "config_version": 2, "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405}, "nodes": nodes, "device": device}


WITNESS_DEVICE = {"model": "net", "host": "192.0.2.50"}


class JoinProblemTests(unittest.TestCase):
    """What the join needs beyond two nodes that can reach each other."""

    def problems(self, first=None, new=None, **override):
        return CLUSTER.pve_cluster_problems(first or node_a(), new or node_b(), settings(**override))

    # Each thing the PBS VM lacks is its own sentence.
    def test_each_thing_the_pbs_vm_lacks_is_refused_by_name(self):
        for lacking, shown in (
            ({"closed_from": ["node-b"]}, "vote port (TCP 5403) does not answer node-b"),
            ({"login": False, "login_error": "Missing sudo password"}, "could not be logged in to with the account and password from 1Password"),
            ({"service": False}, "corosync-qnetd is not running on the PBS VM"),
            ({"root_keys": False}, "does not let root log in with a key"),
        ):
            with self.subTest(lacking=lacking):
                (problem,) = self.problems(witness=dict(READY_WITNESS, **lacking))
                self.assertIn(shown, problem)

    def test_root_may_log_in_with_a_key_only_when_sshd_allows_both(self):
        keys = "pubkeyauthentication yes"
        for lines, allowed in (
            (["permitrootlogin without-password", keys], True),
            (["permitrootlogin prohibit-password", keys], True),
            (["permitrootlogin yes", keys], True),
            (["permitrootlogin forced-commands-only", keys], False),
            (["permitrootlogin no", keys], False),
            (["permitrootlogin yes", "pubkeyauthentication no"], False),
            ([], False),
        ):
            with self.subTest(lines):
                self.assertEqual(CLUSTER.pve_root_key_login(lines), allowed)

    # Absent, stopped, unreadable and a witness elsewhere are different answers.
    def test_the_third_vote_is_set_up_kept_or_refused_from_both_nodes_together(self):
        stopped, unknown = dict(NO_WITNESS, status="stopped"), dict(NO_WITNESS, status="unknown")
        connecting, elsewhere = dict(CONNECTED, state="Connecting"), dict(CONNECTED, endpoint="198.51.100.9:5403")
        plain, voting = in_cluster("node-a", "node-b"), in_cluster("node-a", "node-b", device=WITNESS_DEVICE)
        for corosync, first, new, action in (
            (plain, NO_WITNESS, NO_WITNESS, "setup"),
            (plain, stopped, stopped, "setup"),
            (plain, unknown, stopped, "refuse"),
            (plain, stopped, CONNECTED, "refuse"),
            (voting, CONNECTED, CONNECTED, "keep"),
            (voting, CONNECTED, stopped, "refuse"),
            (voting, CONNECTED, connecting, "refuse"),
            (voting, CONNECTED, elsewhere, "refuse"),
            (voting, stopped, stopped, "refuse"),
            (in_cluster("node-a", "node-b", device={"model": "net", "host": "198.51.100.9"}), CONNECTED, CONNECTED, "refuse"),
        ):
            with self.subTest(corosync=corosync["device"], first=first["status"], new=new["state"]):
                plan = CLUSTER.pve_qdevice_plan(node_a(corosync=corosync, qdevice=first), node_b(corosync=corosync, qdevice=new), ENDPOINT)
                self.assertEqual((plan["action"], bool(plan["reason"])), (action, action == "refuse"))

    # The two states the join cannot finish name the way back.
    def test_a_node_added_but_never_joined_is_refused_alone_with_the_way_back(self):
        half = node_a(corosync=in_cluster("node-a", "node-b"))
        (problem,) = self.problems(half, node_b(pve_manager="8.4.1"), api_login=False)
        self.assertIn('Take node-b off pve-next again (README, "Going back", "The new node was added but never joined")', problem)

    def test_a_cluster_on_pve_next_whose_state_before_it_was_never_saved_is_refused(self):
        (problem,) = self.problems(node_a(corosync=in_cluster("node-a"), baseline=False))
        self.assertIn("what it had before is not saved", problem)
        self.assertEqual(self.problems(node_a(corosync=in_cluster("node-a"))), [])

    # Settings count in both directions, and only a difference in effect counts.
    def test_a_setting_that_only_one_of_two_storages_has_is_a_difference_in_either_direction(self):
        plain, quota = dict(LOCAL, digest="d2"), dict(LOCAL, **{"prune-backups": "keep-last=3"})
        self.assertEqual(CLUSTER.pve_storage_differences(plain, quota), ["prune-backups"])
        self.assertEqual(CLUSTER.pve_storage_differences(quota, plain), ["prune-backups"])
        spelled_out = dict(LOCAL, content="backup,iso,vztmpl", shared=0, disable=False, **{"prune-backups": "keep-all=1"})
        self.assertEqual(CLUSTER.pve_storage_differences(LOCAL, spelled_out), [])

    def test_a_storage_of_the_new_node_that_the_join_would_lose_is_refused(self):
        cases = {
            "it differs from the cluster's": ({"new": [LOCAL, dict(LOCAL, storage="tank", path="/tank")], "first": [LOCAL, dict(LOCAL, storage="tank", path="/other")]}, "they differ in path"),
            "the cluster keeps it from this node": ({"new": [LOCAL, dict(LOCAL, storage="tank")], "first": [LOCAL, dict(LOCAL, storage="tank", nodes="node-a")]}, "restricts its storage tank to node-a"),
            "it is no directory": ({"new": [LOCAL, {"storage": "zfs", "type": "zfspool", "pool": "tank"}], "first": [LOCAL]}, "of type zfspool, which the join cannot put back"),
            "it has a setting pvesm would not take": ({"new": [LOCAL, dict(LOCAL, storage="tank", novel="1")], "first": [LOCAL]}, "has the setting novel"),
        }
        for label, (storages, shown) in cases.items():
            with self.subTest(label):
                (problem,) = self.problems(node_a(storages=storages["first"]), node_b(storages=storages["new"]))
                self.assertIn(shown, problem)

    def test_local_gives_way_to_the_clusters_only_on_a_node_with_the_thin_pool(self):
        first = node_a(storages=[dict(LOCAL, content="iso"), LOCAL_LVM])
        self.assertEqual(self.problems(first), [])
        self.assertEqual(CLUSTER.pve_storages_replaced(first, node_b()), [{"storage": "local", "settings": ["content"]}])
        flat = node_b(storages=[LOCAL], thin_pool=False)
        (problem,) = self.problems(first, flat, restrict_local_lvm=True)
        self.assertIn("storage local is not the cluster's storage of that name: they differ in content", problem)

    def test_an_own_storage_goes_back_with_every_setting_for_that_node_alone_and_is_compared_after(self):
        own = [LOCAL, dict(LOCAL, storage="tank", path="/tank", mkdir=0, **{"prune-backups": "keep-last=3"})]
        (entry,) = CLUSTER.pve_storages_to_restore(own, [LOCAL, LOCAL_LVM])
        self.assertEqual(
            CLUSTER.pve_storage_add_args(entry, "node-b"),
            ["pvesm", "add", "dir", "tank", "--path", "/tank", "--content", "iso,vztmpl,backup", "--prune-backups", "keep-last=3", "--mkdir", "0", "--nodes", "node-b"],
        )
        back = dict(own[1], nodes="node-b")
        self.assertEqual(CLUSTER.pve_storages_back_problems(own, [LOCAL, back], "node-b"), [])
        for now, shown in (([LOCAL], ["tank is missing"]), ([LOCAL, dict(back, nodes="node-a")], ["tank is restricted to node-a"]), ([LOCAL, dict(back, shared=1)], ["tank differs in shared"])):
            self.assertEqual(CLUSTER.pve_storages_back_problems(own, now, "node-b"), shown)

    def test_a_storage_counts_as_usable_only_when_the_node_lists_it_active(self):
        shown = json.dumps([{"storage": "nas-iso", "active": 1}, {"storage": "pbs-nas", "active": 0}])
        self.assertEqual(CLUSTER.pve_inactive_storages(shown, ["nas-iso", "pbs-nas", "tank"]), ["pbs-nas", "tank"])
        self.assertEqual(CLUSTER.pve_inactive_storages("no json", ["nas-iso"]), ["nas-iso"])

    def test_the_cluster_file_system_is_ready_only_with_exactly_the_wanted_nodes_online_and_quorate(self):
        def shown(quorate=1, online=1, name="home"):
            return json.dumps({"cluster": {"name": name, "quorate": quorate}, "nodelist": {"node-a": {"online": 1}, "node-b": {"online": online}}})

        both = ["node-a", "node-b"]
        self.assertTrue(CLUSTER.pve_members_ready(shown(), "home", both))
        for text, wanted in ((shown(quorate=0), both), (shown(online=0), both), (shown(name="other"), both), (shown(), ["node-a"]), ('{"nodename": "node-a"}', ["node-a"]), ("", both)):
            self.assertFalse(CLUSTER.pve_members_ready(text, "home", wanted), text)

    def test_the_votes_are_read_from_what_pvecm_status_prints(self):
        shown = "Cluster information\n-------------------\nName:             home\n\nVotequorum information\n----------------------\nExpected votes:   3\nHighest expected: 3\nTotal votes:      3\nQuorum:           2\nFlags:            Quorate Qdevice \n\nNodes:            2\n"
        self.assertEqual(CLUSTER.pve_votes(shown), {"name": "home", "nodes": 2, "expected": 3, "total": 3, "flags": ["Qdevice", "Quorate"]})
        self.assertEqual(CLUSTER.pve_votes(""), {"name": None, "nodes": None, "expected": None, "total": None, "flags": []})

    def test_a_helper_that_did_not_answer_is_never_a_success(self):
        self.assertEqual(CLUSTER.pve_helper_result({"rc": 0, "stdout": '{"ok": true, "message": ""}'}), {"ok": True, "message": ""})
        self.assertIn("An earlier run of the join is still working", CLUSTER.pve_helper_result({"rc": 75, "stdout": ""})["message"])
        for result in ({"rc": 1, "stdout": ""}, {"rc": 0, "stdout": '{"ok": "yes", "message": ""}'}, {"unreachable": True}):
            said = CLUSTER.pve_helper_result(result)
            self.assertEqual((said["ok"], "whether it finished is unknown" in said["message"]), (False, True))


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


# Native `corosync-cmapctl runtime.config.totem.interface.` output of a daemon whose corosync.conf names only linknumber 0.
CMAP_LINK_0 = "runtime.config.totem.interface.0.mcastport (u16) = 5405\n"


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
            "pvesh get /storage": {"stdout": json.dumps([LOCAL, LOCAL_LVM])},
            "ip": {"stdout": json.dumps([{"ifname": "vmbr0", "addr_info": [{"family": "inet", "local": "192.0.2.6", "prefixlen": 24}]}])},
        }
        for command in ("pveversion", "hostname", "qm", "pct", "lvs", "ip", "corosync-cmapctl", "pvesh"):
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
             "--net-root", str(self.root / "net"), "--cert", str(self.root / "missing.pem"),
             "--baseline", str(self.root / "baseline"), "--qdevice-store", str(self.root / "nssdb")],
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
                "corosync": {"present": False, "cluster_name": None, "config_version": None, "runtime_link_ports": None, "nodes": [], "device": None},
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
        result = subprocess.run([sys.executable, "-I", str(DEPLOY / "files" / "pve-cluster-facts.py"), "--corosync", str(self.corosync), "--baseline", str(self.root / "baseline")], env=env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("qm list", result.stderr)

    def test_a_node_in_a_cluster_reports_its_name_and_members(self):
        self.corosync.write_text(COROSYNC_TWO_NODES)
        self.answers["corosync-cmapctl runtime.config.totem.interface."] = {"stdout": CMAP_LINK_0}
        self.assertEqual(
            self.read()["corosync"],
            {
                "present": True,
                "cluster_name": "home",
                "config_version": 2,
                "link_ports": {"0": 5405}, "runtime_link_ports": {"0": 5405},
                "nodes": [{"name": "node-a", "address": "192.0.2.5", "votes": 1}, {"name": "node-b", "address": "192.0.2.6", "votes": 1}],
                "device": None,
            },
        )

    # A read that failed is not a node without a witness.
    def test_the_witness_is_absent_stopped_running_or_unknown_as_the_nodes_own_daemon_says(self):
        self.assertEqual(self.read()["qdevice"], NO_WITNESS)
        (self.root / "bin" / "corosync-qdevice-tool").write_text(STUB)
        (self.root / "bin" / "corosync-qdevice-tool").chmod(0o755)
        (self.root / "nssdb").mkdir()
        running = "Qdevice information\nQNetd host:\t\t192.0.2.50:5403\nState:\t\t\tConnected\n"
        for answer, wanted in (
            ({"stdout": running}, CONNECTED),
            ({"stdout": "Can't connect to QDevice socket (is QDevice running?): No such file or directory\n", "rc": 3}, dict(NO_WITNESS, status="stopped", store=True)),
            ({"stdout": "Error: CS_ERR_ACCESS\n", "rc": 1}, dict(NO_WITNESS, status="unknown", store=True)),
            ({"stdout": "State:\t\t\tConnected\n"}, dict(NO_WITNESS, status="unknown", store=True)),
        ):
            self.answers["corosync-qdevice-tool -s"] = answer
            self.assertEqual(self.read()["qdevice"], wanted, answer)

    def test_a_third_vote_in_corosync_conf_is_reported_with_its_host(self):
        self.corosync.write_text(COROSYNC_TWO_NODES.replace("quorum {\n", "quorum {\n  device {\n    model: net\n    net {\n      algorithm: ffsplit\n      host: 192.0.2.50\n      tls: on\n    }\n    votes: 1\n  }\n"))
        self.assertEqual(self.read()["corosync"]["device"], WITNESS_DEVICE)

    # A block that names no witness, or never ends, is still a third vote, and none to keep.
    def test_a_third_vote_that_cannot_be_read_is_refused_and_not_taken_as_none(self):
        for block in ("  device {\n    votes: 1\n  }\n", "  device {\n    model: net\n"):
            with self.subTest(block):
                self.corosync.write_text(COROSYNC_TWO_NODES.replace("quorum {\n", "quorum {\n" + block))
                shown = self.read()["corosync"]
                self.assertIsNone(shown["device"]["host"])
                plan = CLUSTER.pve_qdevice_plan(node_a(corosync=shown, qdevice=NO_WITNESS), node_b(corosync=shown, qdevice=NO_WITNESS), ENDPOINT)
                self.assertEqual(plan["action"], "refuse")
                self.assertIn("corosync.conf names no readable witness", plan["reason"])

    def test_the_storages_and_whether_the_state_before_a_join_is_saved_are_reported(self):
        self.assertEqual((self.read()["storages"], self.read()["baseline"]), ([LOCAL, LOCAL_LVM], False))
        (self.root / "baseline").mkdir()
        self.assertTrue(self.read()["baseline"])

    # Review finding udp-cluster-host-exemption: corosync's own port placement is read, not guessed.
    def test_each_link_reports_the_port_corosync_places_it_on(self):
        self.corosync.write_text(
            COROSYNC_TWO_NODES.replace(
                "  interface {\n    linknumber: 0\n  }\n",
                "  interface {\n    linknumber: 0\n    mcastport: 5500\n  }\n  interface {\n    linknumber: 1\n  }\n",
            )
        )
        self.assertEqual(self.read()["corosync"]["link_ports"], {"0": 5500, "1": 5406})

    # HOO-612 finding udp-cluster-host-exemption: the running daemon's ports come from its cmap, not from the file.
    def test_the_running_corosync_reports_its_own_ports_apart_from_the_file(self):
        self.corosync.write_text(COROSYNC_TWO_NODES)
        self.answers["corosync-cmapctl runtime.config.totem.interface."] = {
            "stdout": "runtime.config.totem.interface.0.mcastport (u16) = 5500\nruntime.config.totem.interface.1.mcastport (u16) = 5406\n"
        }
        corosync = self.read()["corosync"]
        self.assertEqual(corosync["link_ports"], {"0": 5405})
        self.assertEqual(corosync["runtime_link_ports"], {"0": 5500, "1": 5406})

    # HOO-612 finding corosync-running-port-key: a daemon whose config keys exist but has no runtime key reports nothing.
    def test_the_parsed_config_copy_in_cmap_is_not_the_running_port(self):
        self.corosync.write_text(COROSYNC_TWO_NODES)
        self.answers["corosync-cmapctl runtime.config.totem.interface."] = {"stdout": "totem.interface.0.mcastport (u16) = 5405\ntotem.interface.0.linknumber (u8) = 0\n"}
        self.assertIsNone(self.read()["corosync"]["runtime_link_ports"])

    def test_a_corosync_that_does_not_answer_has_no_runtime_ports(self):
        self.corosync.write_text(COROSYNC_TWO_NODES)
        for answer in ({"stdout": "", "rc": 0}, {"stdout": CMAP_LINK_0, "rc": 1}):
            self.answers["corosync-cmapctl runtime.config.totem.interface."] = answer
            self.assertIsNone(self.read()["corosync"]["runtime_link_ports"])

    def test_a_volume_group_without_a_thin_pool_is_not_one(self):
        self.answers["lvs"]["stdout"] = "  pve,data,-wi-ao----\n  pve,root,-wi-ao----\n"
        self.assertFalse(self.read()["thin_pool"])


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
