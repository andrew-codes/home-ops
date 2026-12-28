"""What `pve:cluster-join` does and says, on two stand-in nodes and a stand-in PBS VM (tests/fake_proxmox.py).

The order of its writes, and what happens when one is lost, are in tests/test_join_order.py.
Needs `ansible-playbook` and `openssl` (skipped without `openssl`).
"""

import json
import pathlib
import shutil
import socket
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from fake_proxmox import KEYS, OPENSSL, OPERATOR_KEY, PASSWORD, PBS, PBS_PASSWORD, World, host_key  # noqa: E402
import leftovers  # noqa: E402
from needs_ansible import needs_ansible  # noqa: E402

leftovers.begin()

SCRATCH = {"storage": "scratch", "type": "dir", "path": "/srv/scratch", "content": "images", "prune-backups": "keep-last=3", "shared": 0}


@needs_ansible
@unittest.skipUnless(OPENSSL, "openssl is not installed")
class ClusterJoinTests(unittest.TestCase):
    def world(self, **options):
        world = World(**options)
        self.addCleanup(world.close)
        return world

    def assert_refused(self, world, shown, writes=()):
        run = world.runs[-1]
        self.assertFalse(run["success"], run["output"])
        self.assertIn(shown, " ".join(run["output"].split()))
        self.assertEqual([write["did"] for write in world.trace if write["run"] == run["run"]], list(writes))

    def test_a_join_ends_with_three_votes_says_so_and_prints_no_secret(self):
        world = self.world()
        output = world.run().stdout
        self.assertTrue(world.runs[-1]["success"], output)
        self.assertIn("3 of 3 votes, quorate, both nodes connected to the PBS VM", output)
        self.assertEqual(world.runs[-1]["after"], {"joined": ["first", "new"], "votes": 3, "storages_missing": [], "setup_keys": 0, "ssh_drop_ins": [], "ha_calls": []})
        for secret in (PASSWORD, PBS_PASSWORD, json.dumps(PASSWORD)[1:-1]):
            self.assertNotIn(secret, output)
        # The password reached no command line on either node.
        self.assertFalse([call for call in world.state["calls"] if PASSWORD in " ".join(call)])

    def test_a_second_join_changes_nothing_and_an_operator_key_is_in_the_shared_file_once(self):
        world = self.world()
        (world.root / "authorized_keys").write_text(KEYS["first"] + " root@pve-next\n")
        for _ in range(2):
            world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])
        self.assertEqual({write["run"] for write in world.trace}, {1})
        self.assertEqual((world.root / "authorized_keys").read_text(), "%s root@pve-next\n%s\n" % (KEYS["first"], OPERATOR_KEY))

    def test_a_new_nodes_own_storage_is_back_for_that_node_alone_with_the_settings_it_had(self):
        world = self.world(own_storages=[SCRATCH])
        world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])
        (back,) = [entry for entry in world.state["nodes"]["first"]["storages"] if entry["storage"] == "scratch"]
        self.assertEqual({key: str(value) for key, value in back.items()}, {key: str(value) for key, value in dict(SCRATCH, nodes="pve-second").items()})

    # Success rests on what the new node says it can use.
    def test_a_storage_the_new_node_cannot_use_after_the_join_is_not_a_success(self):
        world = self.world()
        world.answer("new", "pvesh get /nodes/pve-second/storage --output-format json", {"stdout": json.dumps([{"storage": "local", "active": 1}, {"storage": "nas-iso", "active": 0}])})
        world.run()
        self.assert_refused(world, "Wait until the new node can use its own storages and the cluster's", ["install", "install", "create", "add"])

    def test_a_node_without_the_thin_pool_joins_only_when_the_restriction_is_accepted(self):
        world = self.world(thin=False)
        world.run()
        self.assert_refused(world, "PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed")
        world.run(cluster_restrict_local_lvm=True)
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])
        (pool,) = [entry for entry in world.state["nodes"]["first"]["storages"] if entry["storage"] == "local-lvm"]
        self.assertEqual(pool["nodes"], "pve-next")

    # All of it is decided before the first write.
    def test_a_pbs_vm_that_is_not_ready_stops_the_join_before_the_first_write(self):
        world = self.world()
        world.change(qnetd="inactive", pbs_root_login="no")
        world.run()
        self.assert_refused(world, "corosync-qnetd is not running on the PBS VM. Prepare it with yarn nx run pbs:deploy-qdevice.")
        self.assertIn("does not let root log in with a key", world.runs[-1]["output"])
        world.change(qnetd="active", pbs_root_login="prohibit-password")
        world.run(cluster_qdevice_port=1)
        self.assert_refused(world, "vote port (TCP 1) does not answer first")

    def test_a_pbs_vm_that_refuses_the_login_is_named_among_the_reasons(self):
        world = self.world(thin=False)
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            world.run(cluster_pbs_login={"ansible_connection": "ssh", "ansible_host": "127.0.0.1", "ansible_port": closed.getsockname()[1]})
        self.assert_refused(world, "The PBS VM could not be logged in to with the account and password from 1Password")
        self.assert_refused(world, "PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed")

    def test_a_saved_pbs_key_that_is_not_the_machines_stops_the_join_before_its_password_is_used(self):
        world = self.world()
        world.run(cluster_pbs_host_key=host_key(9))
        self.assert_refused(world, "could not complete an SSH key exchange with the PBS VM under the host key verified for it")
        self.assertEqual(world.calls("pbs"), [])

    # A run whose connection ended leaves its pvecm working on the node.
    def test_a_join_beside_an_earlier_one_that_is_still_working_starts_no_second_pvecm(self):
        world = self.world()
        world.run("join", "add", "killed before")
        world.change(lock_held=True)
        world.run()
        self.assert_refused(world, "An earlier run of the join is still working on the node.")
        world.change(lock_held=False)
        world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])

    # A cluster nobody can go back from is not extended.
    def test_a_cluster_made_by_hand_without_a_saved_state_is_not_joined(self):
        world = self.world()
        world.run("join", "create", "killed after")
        (world.root / "first" / "baseline").rename(world.root / "elsewhere")
        world.run()
        self.assert_refused(world, "what it had before is not saved on it")

    # resources/pbs/README.md: a PBS VM is replaced months after the join, when the new node holds guests.
    def test_the_vote_is_set_up_again_on_a_replaced_pbs_vm_while_the_new_node_holds_a_guest(self):
        world = self.world()
        world.run()
        world.answer("new", "qm list", {"stdout": "VMID NAME STATUS\n 120 guest running\n"})
        world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])
        world.remove_the_third_vote()
        world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])
        self.assertEqual([write["did"] for write in world.trace if write["run"] > 1], ["vote"])

    def test_the_new_nodes_saved_state_can_go_after_the_join_and_pve_nexts_is_said_to_stay(self):
        world = self.world(own_storages=[SCRATCH])
        world.run()
        self.assertIn("remove it on pve-second only: pve-next needs its copy", " ".join(world.runs[-1]["output"].split()))
        shutil.rmtree(world.root / "new" / "baseline")
        world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])
        self.assertEqual({write["run"] for write in world.trace}, {1})

    # A third vote that is there but not working is not set up again.
    def test_a_third_vote_that_lost_its_connection_is_refused_until_it_is_back_or_removed(self):
        world = self.world()
        world.run()
        world.answer("new", "corosync-qdevice-tool", {"stdout": "QNetd host:\t\t%s:%d\nState:\t\t\tConnecting\n" % (PBS, world.vote_port)})
        world.run()
        self.assert_refused(world, "otherwise run pvecm qdevice remove on pve-next and join again")
        world.answer("new", "corosync-qdevice-tool")
        world.remove_the_third_vote()
        world.run()
        self.assertTrue(world.runs[-1]["success"], world.runs[-1]["output"])


if __name__ == "__main__":
    unittest.main()
