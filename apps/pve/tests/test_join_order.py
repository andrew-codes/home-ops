"""The order of the join, by a bounded replay of the real play against tests/join_order_spec.py.

Each write a complete join makes on the nodes is lost in each way tests/fake_proxmox.py knows, the setup key is
taken away as scripts/cluster.ts does, and the join is run again; the spec judges every write and every end.
A half-added node is taken off pve-next as README.md, "Going back", says, and the join then finishes too.
Then the spec is broken on purpose: the same play with one step moved or left out must be refused by the rule
that step serves.

Not reached: two writes lost in one join, a new node that is cut off after it received corosync.conf and before
its pvecm add ended, a node that answers wrongly instead of being lost, and the Proxmox commands themselves, which
are stand-ins.
"""

import concurrent.futures
import os
import pathlib
import re
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from fake_proxmox import DEPLOY, OPENSSL, World  # noqa: E402
from join_order_spec import order_violations  # noqa: E402
import leftovers  # noqa: E402
from needs_ansible import needs_ansible  # noqa: E402

leftovers.begin()

FORM = "tasks/cluster-form.yml"
VOTE = "tasks/cluster-vote.yml"
REVOKE = "cluster-revoke.yml"
JUDGE = "filter_plugins/pve_cluster.py"
SCRATCH = {"storage": "scratch", "type": "dir", "path": "/srv/scratch", "content": "images"}
WRITES = ("install", "set storage", "create", "add", "add storage", "vote")
# For every write but the vote, being killed before it leaves what being killed after the one before it leaves.
CASES = [(did, how) for did in WRITES for how in ("killed after", "answer lost")] + [("add", "node lost"), ("vote", "node lost"), ("vote", "killed before")]


def step(text, name):
    """The top-level step `name` of a task file, with the text around it."""
    parts = re.split(r"(?m)^(?=- name: )", text)
    index = next(number for number, part in enumerate(parts) if part.startswith("- name: %s\n" % name))
    return "".join(parts[:index]), parts[index], "".join(parts[index + 1 :])


def without(name):
    def change(text):
        before, _, after = step(text, name)
        return before + after

    return change


def moved(name, behind):
    def change(text):
        before, body, after = step(text, name)
        head, target, tail = step(before + after, behind)
        return head + target + body + tail

    return change


def replaced(old, new):
    def change(text):
        if old not in text:
            raise AssertionError("the play no longer has %r" % old)
        return text.replace(old, new)

    return change


BREAKS = {
    "both states saved after the cluster was created": (1, FORM, moved("Save what each node had before it is in the cluster", "Create the cluster"), None),
    "the witness client installed after the cluster was created": (2, FORM, moved("Install the witness client on a node that lacks it", "Create the cluster"), None),
    "a cluster created whatever was read": (3, FORM, replaced("  when: not cluster_facts.corosync.present\n", ""), ("create", "killed after")),
    "no wait for pve-next's cluster file system": (4, FORM, without("Wait until pve-next's cluster file system takes writes"), None),
    "the certificate read before the cluster was created": (4, FORM, replaced("(cluster_first_reread.stdout | from_json).fingerprint, 'password'", "cluster_facts.fingerprint, 'password'"), None),
    "local-lvm offered to a node without the pool": (5, FORM, without("Keep the cluster's local-lvm on pve-next when the new node has no thin pool"), None),
    "a vote set up over an earlier one's certificates": (6, VOTE, without("Remove the certificates an unfinished setup left"), ("vote", "node lost")),
    "a setup key without an end": (6, VOTE, replaced(',expiry-time="{{ cluster_grant_end.stdout }}"', ""), None),
    "a setup key from any address": (6, VOTE, replaced('from="{{ cluster_first_address }}",', ""), None),
    "own storages not put back": (7, FORM, without("Put back the new node's own storages and check what it can use"), None),
    "a setup key that is not taken away": (8, REVOKE, replaced("        state: absent\n", "        state: absent\n      when: false\n"), None),
    "a half-added node refused without the way back": (10, JUDGE, replaced("if not resume and _members(first) == {first_identity, new_identity}:", "if False:"), ("add", "node lost")),
    "a half-done vote set up again without what makes it possible": (10, VOTE, without("Remove the certificates an unfinished setup left"), ("vote", "node lost")),
}


@needs_ansible
@unittest.skipUnless(OPENSSL, "openssl is not installed")
class JoinOrderTests(unittest.TestCase):
    def world(self, **options):
        world = World(thin=False, own_storages=[SCRATCH], **options)
        self.addCleanup(world.close)
        return world

    def join(self, world, *lost):
        return world.run("join", *lost, cluster_restrict_local_lvm=True)

    def complete(self):
        world = self.world()
        self.join(world)
        self.join(world)
        return world

    def replay(self, did, how):
        world = self.world()
        self.join(world, did, how)
        if how == "answer lost":
            # The nodes are as they are when the run is killed after the same write, whose next run is replayed.
            return world
        self.join(world)
        if (did, how) == ("add", "node lost"):
            world.take_the_new_node_off_pve_next()
            self.join(world)
        return world

    def lost_for_good(self):
        """The computer that runs the join is lost with the key still let in, so nothing takes it away."""
        world = self.world()
        world.run("join", "vote", "killed before", revoke=False, cluster_restrict_local_lvm=True)
        self.assertEqual(world.runs[0]["after"].pop("setup_keys"), 1)
        # Rule 8 is about a key that was taken away. This one ends by itself, which rule 6 judged at the write.
        world.runs[0]["after"]["setup_keys"] = 0
        self.join(world)
        return world

    def broken(self, file, change, lost):
        folder = tempfile.TemporaryDirectory(prefix="broken-")
        self.addCleanup(folder.cleanup)
        deploy = pathlib.Path(folder.name) / "deploy"
        shutil.copytree(DEPLOY, deploy)
        (deploy / file).write_text(change((deploy / file).read_text()))
        world = self.world(deploy=deploy)
        self.join(world, *(lost or ()))
        if lost:
            self.join(world)
        return world

    def test_whatever_write_is_lost_the_join_keeps_its_order_and_the_next_run_finishes_it(self):
        jobs = {("a complete join and its rerun",): self.complete, ("the controller lost for good",): self.lost_for_good}
        jobs.update({case: (lambda case=case: self.replay(*case)) for case in CASES})
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(20, max(4, (os.cpu_count() or 4) * 2 // 3))) as pool:
            replays = {case: pool.submit(job) for case, job in jobs.items()}
            broken = {label: pool.submit(self.broken, file, change, lost) for label, (_, file, change, lost) in BREAKS.items()}
        for case, replay in replays.items():
            with self.subTest(", ".join(case)):
                world = replay.result()
                last = world.runs[-1]
                self.assertEqual(order_violations(world.trace, world.runs), [], "[written order spec, bounded replay of the real play] " + last["output"])
                if case in CASES:
                    self.assertEqual(world.runs[0]["lost"], case[1], "the join never came to the write")
                self.assertEqual(last["success"], "answer lost" not in case, last["output"])
        whole = replays[("a complete join and its rerun",)].result()
        self.assertEqual({write["did"] for write in whole.trace if write["run"] == 1}, set(WRITES), "the replay does not lose every write of a join")
        self.assertEqual([write for write in whole.trace if write["run"] == 2], [], "a finished join wrote again")
        self.assertIn("The new node was added but never joined", replays[("add", "node lost")].result().runs[1]["output"])
        for label, replay in broken.items():
            with self.subTest("broken on purpose: " + label):
                world = replay.result()
                rule = BREAKS[label][0]
                found = order_violations(world.trace, world.runs)
                self.assertTrue([line for line in found if line.startswith("rule %d:" % rule)], "rule %d did not refuse it: %s\n%s" % (rule, found, world.runs[-1]["output"][-3000:]))


if __name__ == "__main__":
    unittest.main()
