"""Writes the bounded check of PVENVMeHealthMetricsMissing as a vmalert-tool test file.

Intent: the NVMe heartbeat alert fires for each Proxmox VE node whose health timer stops pushing,
including a second node, whatever the other nodes do. As one rule, written from that intent and
not from the expressions: PVENVMeHealthMetricsMissing fires once for each named node that has not
pushed for 25 minutes or never pushed, and for no other host. The named nodes are pve-next,
always, and the second node while the sealed secret pve-expected-nodes names it.

Every case is written: pve-next, the second node ("second-node", standing in for its private
name) and the retired host "pve" (named nowhere) each push, stop or never push, 27 cases for one
state of the secret. scripts/test-rules.sh runs the file of each state against the committed pve
rules and the pve-expected-nodes rules Flux renders for that state, 54 cases in all. The 25
minutes themselves are pinned by the example tests in pve-rules.test.yaml and
pve-rules-expected.test.yaml, so each case is evaluated well past them.

    python3 tests/nvme_heartbeat_cases.py named|default > cases.test.yaml
"""

import itertools
import sys

HOSTS = ("pve-next", "second-node", "pve")
# One sample a minute for an hour, the last push at minute 10, or no series at all.
HISTORIES = {"pushing": "1x60", "stopped": "1x10 _x50", "never": None}
EVAL_TIME = "50m"
RULE_FILES = {
    "named": ("rules-nvme.yaml", "rules-nvme-expected.yaml"),
    "default": ("rules-nvme.yaml", "rules-nvme-expected-default.yaml"),
}


def named_hosts(secret):
    return ("pve-next", "second-node") if secret == "named" else ("pve-next",)


def expected_hosts(secret, history):
    return sorted(host for host in named_hosts(secret) if history[host] != "pushing")


def case(secret, history):
    state = "the secret names second-node" if secret == "named" else "no secret"
    lines = [
        "  - name: %s, %s" % (", ".join("%s %s" % (host, history[host]) for host in HOSTS), state),
        "    interval: 1m",
        "    input_series:",
    ]
    for host in HOSTS:
        values = HISTORIES[history[host]]
        if values is not None:
            lines.append("      - series: 'nvme_health_push_timestamp_seconds{host=\"%s\"}'" % host)
            lines.append('        values: "%s"' % values)
    # A case where no host ever pushed still needs one series for vmalert-tool to run.
    lines.append("      - series: 'up{job=\"vmagent\"}'")
    lines.append('        values: "1x60"')
    lines.append("    alert_rule_test:")
    lines.append("      - eval_time: %s" % EVAL_TIME)
    lines.append("        alertname: PVENVMeHealthMetricsMissing")
    hosts = expected_hosts(secret, history)
    if not hosts:
        lines.append("        exp_alerts: []")
    else:
        lines.append("        exp_alerts:")
        for host in hosts:
            lines.append("          - exp_labels:")
            lines.append("              severity: warning")
            lines.append("              host: %s" % host)
    return lines


def main(argv):
    if len(argv) != 1 or argv[0] not in RULE_FILES:
        print(__doc__, file=sys.stderr)
        return 2
    secret = argv[0]
    out = ["rule_files:"] + ["  - %s" % name for name in RULE_FILES[secret]]
    out += ["evaluation_interval: 1m", "", "tests:"]
    for combination in itertools.product(HISTORIES, repeat=len(HOSTS)):
        out += case(secret, dict(zip(HOSTS, combination)))
        out.append("")
    sys.stdout.write("\n".join(out))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
