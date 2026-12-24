"""The written order spec of the UDP listener's job in tasks/cluster-reach.yml.

It judges a trace: what the receiver was sent, in order, and what the play then said. It is written from the
rules below and knows nothing of the play's code. tests/test_cluster_playbook.py replays the real play against
a receiver that is lost in many ways and applies it to each replay; tests/test_reach_order_spec.py applies it
to hand-made traces, so the spec itself is seen to accept the right orders and refuse each wrong one.

An event is one module run on the receiver:
  module        async_status (a poll or the removal) or another module; the launch is the event after which a job file exists that did not before
  request_lost  the request never arrived, so nothing ran
  reply_lost    the module ran and its answer was lost
  before, after the receiver's job files around it, as {job: True once the listener wrote its result}
The outcome is {"success": bool, "left": [job files still there at the end], "output": the play's text}.

Rules:
  1. A poll or a removal comes after the launch.
  2. A job file is removed only after a poll whose answer arrived showed the listener's result written.
  3. A job file is never removed while the listener has not written its result.
  4. The play never ends in success while a job file is left.
  5. Where the end of the listener was never confirmed, the failure never tells the operator to remove the
     job file now: it says to wait for the end first.
  6. Where the end was confirmed and the removal failed, the failure may tell the operator to remove it.
"""

REMOVE_NOW = "The listener has ended, so remove it"
WAIT_FIRST = "Once the listener has ended"


def _removed(event):
    return [job for job in event["before"] if job not in event["after"]] if not event["request_lost"] else []


def order_violations(events, outcome):
    found = []
    launched = False
    confirmed = False
    for number, event in enumerate(events, 1):
        if any(job not in event["before"] for job in event["after"]):
            launched = True
        if event["module"] != "async_status":
            continue
        if not launched:
            found.append("rule 1: command %d polled or removed before any launch" % number)
        for job in _removed(event):
            if not event["before"][job]:
                found.append("rule 3: command %d removed %s while the listener had not written its result" % (number, job))
            elif not confirmed:
                found.append("rule 2: command %d removed %s with no earlier poll whose answer showed the result written" % (number, job))
        if not event["request_lost"] and not event["reply_lost"] and any(event["after"].get(job) for job in event["before"]) and not _removed(event):
            confirmed = True
    if outcome["success"] and outcome["left"]:
        found.append("rule 4: the play ended in success with %s left on the receiver" % ", ".join(outcome["left"]))
    # A task's own name ("Remove the listener's job file ...") is not what the operator is told.
    text = " ".join(" ".join(line for line in outcome["output"].splitlines() if not line.startswith("TASK [")).split())
    if not outcome["success"]:
        if REMOVE_NOW in text and not confirmed:
            found.append("rule 5: the failure tells the operator to remove the job file now, but the listener's end was never confirmed")
        if "remove" in text.lower() and not confirmed and WAIT_FIRST not in text:
            found.append("rule 5: the failure directs a removal without telling the operator to wait for the listener's end")
    return found
