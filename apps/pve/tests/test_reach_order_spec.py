import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from reach_order_spec import order_violations  # noqa: E402

JOB = "1.2"


def event(module, before=None, after=None, request_lost=False, reply_lost=False):
    before = {} if before is None else before
    return {"module": module, "request_lost": request_lost, "reply_lost": reply_lost, "before": before, "after": before if after is None else after}


LAUNCH = event("command", {}, {JOB: False})
POLL_RUNNING = event("async_status", {JOB: False})
POLL_FINISHED = event("async_status", {JOB: True})
REMOVAL = event("async_status", {JOB: True}, {})
OK = {"success": True, "left": [], "output": ""}


def failed(output, left=()):
    return {"success": False, "left": list(left), "output": output}


class OrderSpecTests(unittest.TestCase):
    """HOO-612 finding preflight-order-spec: the order of launch, completion, a lost reply and a reconnect, as a written spec."""

    def test_a_listener_that_ended_then_was_polled_then_removed_is_in_order(self):
        self.assertEqual(order_violations([LAUNCH, POLL_RUNNING, POLL_FINISHED, REMOVAL], OK), [])

    def test_a_lost_reply_and_a_reconnect_before_the_confirming_poll_are_in_order(self):
        lost = event("async_status", {JOB: True}, reply_lost=True)
        refused = event("async_status", {JOB: True}, request_lost=True)
        self.assertEqual(order_violations([LAUNCH, refused, lost, POLL_FINISHED, REMOVAL], OK), [])

    def test_a_removal_after_a_poll_whose_answer_was_lost_is_out_of_order(self):
        lost = event("async_status", {JOB: True}, reply_lost=True)
        (found,) = order_violations([LAUNCH, lost, REMOVAL], OK)
        self.assertIn("rule 2", found)

    def test_a_removal_with_no_poll_at_all_is_out_of_order(self):
        (found,) = order_violations([LAUNCH, REMOVAL], OK)
        self.assertIn("rule 2", found)

    def test_a_removal_while_the_listener_still_runs_is_out_of_order(self):
        running = event("async_status", {JOB: False}, {})
        found = order_violations([LAUNCH, POLL_FINISHED, running], OK)
        self.assertEqual([item[:6] for item in found], ["rule 3"])

    def test_a_poll_before_the_launch_is_out_of_order(self):
        (found,) = order_violations([POLL_RUNNING, LAUNCH], OK)
        self.assertIn("rule 1", found)

    def test_success_with_a_job_file_left_is_refused(self):
        (found,) = order_violations([LAUNCH, POLL_FINISHED], {"success": True, "left": [JOB], "output": ""})
        self.assertIn("rule 4", found)

    def test_an_unconfirmed_end_never_tells_the_operator_to_remove_the_file_now(self):
        now = "The UDP listener's job file may still be on the receiver (its removal failed). The listener has ended, so remove it from the async directory of root there."
        found = order_violations([LAUNCH, event("async_status", {JOB: False}, request_lost=True)], failed(now, [JOB]))
        self.assertTrue(found and all(item.startswith("rule 5") for item in found), found)
        bare = "The job file may be left on the receiver. Remove it."
        self.assertIn("rule 5", order_violations([LAUNCH], failed(bare, [JOB]))[0])
        waiting = "The listener's end was not confirmed. Do not remove the job file before then. Once the listener has ended, remove the file."
        self.assertEqual(order_violations([LAUNCH], failed(waiting, [JOB])), [])

    def test_a_confirmed_end_with_a_failed_removal_may_tell_the_operator_to_remove_the_file(self):
        now = "The job file may still be on the receiver (its removal failed). The listener has ended, so remove it from the async directory of root there."
        self.assertEqual(order_violations([LAUNCH, POLL_FINISHED], failed(now, [JOB])), [])


if __name__ == "__main__":
    unittest.main()
