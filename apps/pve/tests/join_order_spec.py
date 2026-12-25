"""The written order spec of tasks/cluster-form.yml: what a join may do, when, and how it may end.

In one sentence: whatever a join loses and wherever it stops, neither node is changed before its state is
saved, no write meets a cluster that is not ready for it, and running the join again finishes it or names
what to undo first.

It judges a trace: every write the two nodes were asked for, in order, with the state each one met, and how
each run ended. It is written from the rules below and knows nothing of the play's code.
tests/test_join_order_spec.py applies it to hand-made traces, so the spec itself is seen to accept the right
orders and refuse each wrong one; tests/test_join_order.py replays the real play against two stand-in nodes
(tests/fake_proxmox.py) and applies it to each replay.

A write is {run, on, did, met, lost, ...}: `did` is one of install, set storage, create, add, add storage,
remove certificates and vote; `met` is the state before it; `lost` is how the caller lost it, or None.
A run is {run, lost, success, output, after}: `after` is what was left once the setup key was taken away.

Rules:
  1. Neither node is brought into a cluster before what both had is saved.
  2. Neither node is brought into a cluster before both have the witness client.
  3. The cluster is created on pve-next, and only when there is none.
  4. The new node is added only while pve-next's cluster file system takes writes, trusting the certificate
     pve-next serves at that moment, with a password no process list shows.
  5. A new node without a thin pool is added only once local-lvm is kept to pve-next.
  6. The third vote is set up only from pve-next with both nodes in the cluster and no certificates of an
     earlier setup; the PBS VM lets in exactly one key then: pve-next's, from its address only, for at most
     15 minutes; and every machine the setup connects to is held to its saved host key.
  7. A run that says it succeeded left both nodes in the cluster, three votes and the new node's own storages.
  8. However a run ends, no setup key is left on the PBS VM once it was taken away, and a run that was not
     killed leaves no SSH setting behind on pve-next.
  9. A run that fails says why, never with an error of the play's own code.
 10. The run after a lost one succeeds, or changes nothing and names the README's section on going back.
 11. HA is never touched.
"""

import re

GRANT_SECONDS = 15 * 60
MACHINES = 3
CODE_ERRORS = ("undefined variable", "is undefined", "Expecting value", "has no attribute", "templating error", "Error while resolving value", "Unable to look up", "Traceback")


def _write_violations(write):
    met, did = write["met"], write["did"]
    if did in ("create", "add"):
        if sorted(met["baseline"]) != ["first", "new"]:
            yield 1, "%s ran while the state of %s was saved" % (did, met["baseline"] or "no node")
        if sorted(met["client"]) != ["first", "new"]:
            yield 2, "%s ran while %s had the witness client" % (did, met["client"] or "no node")
    if did == "create" and (write["on"] != "first" or met["members"]):
        yield 3, "create ran on %s in a cluster of %s" % (write["on"], met["members"])
    if did == "add":
        if write["on"] != "new" or not met["writable"]:
            yield 4, "add ran on %s before pve-next's cluster file system took writes" % write["on"]
        if not write["trusts_served_certificate"]:
            yield 4, "add trusted another certificate than the one pve-next serves"
        if write["password_shown"]:
            yield 4, "add had the root password on its command line"
        if not met["thin"] and not met["restricted"]:
            yield 5, "add ran while local-lvm was offered to a node without the pool"
    if did == "vote":
        if write["on"] != "first" or sorted(met["members"]) != ["first", "new"] or not met["writable"]:
            yield 6, "the vote was set up on %s in a cluster of %s" % (write["on"], met["members"])
        if met["certificates"]:
            yield 6, "the vote was set up over the certificates of an earlier setup"
        grants = met["grants"]
        if len(grants) != 1 or not grants[0]["key"] or not grants[0]["restricted"] or grants[0]["from"] != write["first_address"]:
            yield 6, "the PBS VM let in %s" % grants
        elif grants[0]["seconds"] is None or not 0 < grants[0]["seconds"] <= GRANT_SECONDS:
            yield 6, "the PBS VM let the key in for %s seconds" % grants[0]["seconds"]
        if met["pinned"] != write["saved_keys"] or len(met["pinned"]) != MACHINES:
            yield 6, "the setup's connections were held to the keys of %s" % sorted(met["pinned"])


def _run_violations(run, before, writes):
    after = run["after"]
    if run["success"]:
        if after["joined"] != ["first", "new"] or after["votes"] != 3 or after["storages_missing"]:
            yield 7, "it said it succeeded with %s joined, %d votes and the storages %s missing" % (after["joined"], after["votes"], after["storages_missing"])
    if after["setup_keys"]:
        yield 8, "%d setup key(s) left on the PBS VM" % after["setup_keys"]
    killed = run["lost"] not in (None, "answer lost")
    if not killed and after["ssh_drop_ins"]:
        yield 8, "%s left on pve-next" % after["ssh_drop_ins"]
    if not run["success"] and not killed:
        shown = [error for error in CODE_ERRORS if error in run["output"]]
        if shown or not re.search(r"(?m)^(fatal|failed): \[", run["output"]):
            yield 9, "it failed with %s" % (shown or "no reason")
    if before is not None and before["lost"] and not run["lost"] and not run["success"]:
        if writes:
            yield 10, "the run after a lost one failed after it changed %s" % [write["did"] for write in writes]
        elif "Going back" not in run["output"]:
            yield 10, "the run after a lost one failed without naming what to undo"
    if after["ha_calls"]:
        yield 11, "ha-manager was called: %s" % after["ha_calls"]


def order_violations(writes, runs):
    found = []
    for number, write in enumerate(writes, 1):
        found += ["rule %d: write %d (run %d): %s" % (rule, number, write["run"], what) for rule, what in _write_violations(write)]
    for before, run in zip([None] + runs, runs):
        mine = [write for write in writes if write["run"] == run["run"]]
        found += ["rule %d: run %d: %s" % (rule, run["run"], what) for rule, what in _run_violations(run, before, mine)]
    return found
