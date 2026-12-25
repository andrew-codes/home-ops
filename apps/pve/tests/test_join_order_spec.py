"""The order spec of the join on hand-made traces: it accepts a right order and refuses each wrong one."""

import copy
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from join_order_spec import order_violations  # noqa: E402

KEYS = {"192.0.2.5": "ssh-ed25519 A", "192.0.2.6": "ssh-ed25519 B", "192.0.2.50": "ssh-ed25519 C"}
READY = {
    "baseline": ["first", "new"], "client": ["first", "new"], "members": [], "writable": False,
    "certificates": [], "thin": True, "restricted": False, "grants": [], "pinned": {},
}
GRANT = {"from": "192.0.2.5", "seconds": 899.0, "key": True, "restricted": True}
AFTER = {"joined": ["first", "new"], "votes": 3, "storages_missing": [], "setup_keys": 0, "ssh_drop_ins": [], "ha_calls": []}


def write(did, on="first", run=1, met=(), **about):
    return dict({"run": run, "on": on, "did": did, "met": dict(READY, **dict(met)), "lost": None}, **about)


def complete():
    """A join that did everything in the right order."""
    return [
        write("create"),
        write("add", "new", met={"members": ["first"], "writable": True}, trusts_served_certificate=True, password_shown=False),
        write("vote", met={"members": ["first", "new"], "writable": True, "grants": [GRANT], "pinned": KEYS}, first_address="192.0.2.5", saved_keys=KEYS),
    ]


def ended(run=1, lost=None, success=True, output="", **after):
    return {"run": run, "lost": lost, "success": success, "output": output, "after": dict(AFTER, **after)}


class JoinOrderSpecTests(unittest.TestCase):
    def refused(self, rule, writes=None, runs=None):
        found = order_violations(complete() if writes is None else writes, runs or [ended()])
        self.assertTrue(found and all(line.startswith("rule %d:" % rule) for line in found), found)

    def changed(self, number, met=(), **about):
        writes = copy.deepcopy(complete())
        writes[number]["met"].update(met)
        writes[number].update(about)
        return writes

    def test_a_complete_join_and_a_rerun_that_changes_nothing_are_accepted(self):
        self.assertEqual(order_violations(complete(), [ended(), ended(run=2)]), [])

    def test_a_lost_run_that_the_next_one_finishes_or_refuses_by_name_is_accepted(self):
        lost = ended(lost="killed after", success=False, joined=["first"], votes=1, ssh_drop_ins=["setup.conf"])
        self.assertEqual(order_violations(complete()[:1], [lost, ended(run=2)]), [])
        refusal = ended(run=2, success=False, joined=["first"], votes=2, output='fatal: [localhost]: take it off again (README, "Going back")')
        self.assertEqual(order_violations(complete()[:1], [lost, refusal]), [])

    def test_a_membership_write_before_both_states_are_saved_or_a_client_is_missing_is_refused(self):
        for number in (0, 1):
            self.refused(1, self.changed(number, {"baseline": ["first"]}))
            self.refused(2, self.changed(number, {"client": []}))

    def test_a_cluster_created_on_the_new_node_or_over_another_is_refused(self):
        self.refused(3, self.changed(0, on="new"))
        self.refused(3, self.changed(0, {"members": ["first"]}))

    def test_an_add_that_is_early_trusts_another_certificate_or_shows_the_password_is_refused(self):
        self.refused(4, self.changed(1, {"writable": False}))
        self.refused(4, self.changed(1, trusts_served_certificate=False))
        self.refused(4, self.changed(1, password_shown=True))

    def test_a_node_without_the_pool_added_before_local_lvm_is_restricted_is_refused(self):
        self.refused(5, self.changed(1, {"thin": False}))
        self.assertEqual(order_violations(self.changed(1, {"thin": False, "restricted": True}), [ended()]), [])

    def test_a_vote_set_up_too_early_over_old_certificates_or_under_other_keys_is_refused(self):
        self.refused(6, self.changed(2, {"members": ["first"]}))
        self.refused(6, self.changed(2, {"certificates": ["new"]}))
        self.refused(6, self.changed(2, {"pinned": dict(KEYS, **{"192.0.2.50": "ssh-ed25519 D"})}))
        self.refused(6, self.changed(2, {"pinned": {}}))

    def test_a_setup_key_that_is_missing_doubled_wider_or_does_not_end_in_time_is_refused(self):
        for grants in ([], [GRANT, GRANT], [dict(GRANT, seconds=None)], [dict(GRANT, seconds=901)], [dict(GRANT, seconds=-1)], [dict(GRANT, **{"from": None})], [dict(GRANT, key=False)], [dict(GRANT, restricted=False)]):
            with self.subTest(grants=grants):
                self.refused(6, self.changed(2, {"grants": grants}))

    def test_a_success_without_the_whole_result_is_refused(self):
        for after in ({"joined": ["first"]}, {"votes": 2}, {"storages_missing": ["scratch"]}):
            with self.subTest(after=after):
                self.refused(7, runs=[ended(**after)])

    def test_what_a_run_leaves_behind_is_refused(self):
        self.refused(8, runs=[ended(setup_keys=1)])
        self.refused(8, runs=[ended(ssh_drop_ins=["setup.conf"])])
        self.refused(11, runs=[ended(ha_calls=[["first", "ha-manager", "add"]])])

    def test_a_failure_without_a_reason_is_refused(self):
        self.refused(9, runs=[ended(success=False, output="")])
        self.refused(9, runs=[ended(success=False, output="fatal: [first]: 'x' is undefined")])

    def test_a_rerun_that_fails_after_a_write_or_without_the_way_back_is_refused(self):
        lost = ended(lost="killed after", success=False)
        self.refused(10, runs=[lost, ended(run=2, success=False, output="fatal: [first]: no")])
        self.refused(10, complete() + [write("create", run=2)], [lost, ended(run=2, success=False, output="fatal: [first]: Going back")])


if __name__ == "__main__":
    unittest.main()
