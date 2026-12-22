#!/usr/bin/env bash
# Unit-tests deployments/production/alerting/pve-vmrules.yaml with vmalert-tool: it
# feeds the series in tests/pve-rules.test.yaml to the rules and checks which alerts
# fire. Needs docker and yq.
#
#   bash apps/pve/scripts/test-rules.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
vmrule="$root/../../deployments/production/alerting/pve-vmrules.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmalert-tool:v1.156.0"
# yq runs in docker too, so a developer machine and CI read the YAML the same way.
yq_image="mikefarah/yq:4.54.3"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"

# The rules live in a VMRule, which vmalert-tool cannot read, so the rule groups
# are extracted into a plain rules file first.
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$vmrule" >"$work/rules.yaml"
# The record of PVEStorageGuardSilent is edited in production: an operator adds a line after
# a guard's first heartbeat and deletes it on retirement. The tests must not depend on which
# lines the committed file has, so both variants are built from it here: no line at all, and
# exactly one line for pve-next / nic1 (written as the operator would write it).
# Both variants change only the PVEStorageGuardSilent rule: awk drops its entry lines (also the
# commented sample) and, for the recorded variant, adds one after the empty first term. The
# committed file itself is parsed unchanged by the first test run below, so a malformed entry
# is caught by vmalert-tool's own parser, not by a pattern here.
entry='or label_replace(label_replace(vector(1), "host", "pve-next", "", ""), "nic", "nic1", "", "")'
rewrite() {
  awk -v add="$1" -v entry="$entry" '
    /- (alert|record): / { inside = ($0 ~ /alert: PVEStorageGuardSilent$/) }
    inside && /^ *(# )?or label_replace\(/ { next }
    { print }
    inside && add == "yes" && /^ *vector\(1\) < 0$/ { match($0, /^ */); printf "%s%s\n", substr($0, 1, RLENGTH), entry; found = 1 }
    END { if (!found && add == "yes") exit 1 }
  ' "$work/rules.yaml"
}
grep -q 'vector(1) < 0' "$work/rules.yaml" || { echo "the record of PVEStorageGuardSilent was not found" >&2; exit 1; }
rewrite no >"$work/rules-empty.yaml"
rewrite yes >"$work/rules-recorded.yaml"
grep -qF "$entry" "$work/rules-recorded.yaml" || { echo "the record line was not added" >&2; exit 1; }
# The rule of the expected nodes holds a Flux substitution for the private host name of a node
# (deployments/production/pve-expected-nodes). It is tested with a made-up name and with the
# default Flux applies when the secret does not exist.
expected="$root/../../deployments/production/pve-expected-nodes/pve-expected-nodes-vmrule.yaml"
placeholder='${PVE_EXPECTED_NODE_2:-pve-next}'
grep -qF "$placeholder" "$expected" || { echo "the expected node placeholder was not found" >&2; exit 1; }
sed "s|\${PVE_EXPECTED_NODE_2:-pve-next}|second-node|" "$expected" | docker run --rm -i "$yq_image" '{"groups": .spec.groups}' >"$work/rules-expected.yaml"
sed "s|\${PVE_EXPECTED_NODE_2:-pve-next}|pve-next|" "$expected" | docker run --rm -i "$yq_image" '{"groups": .spec.groups}' >"$work/rules-expected-default.yaml"
cp "$root/tests/pve-rules-expected.test.yaml" "$root/tests/pve-rules-expected-default.test.yaml" "$work/"

cp "$root/tests/pve-rules-committed.test.yaml" "$root/tests/pve-rules.test.yaml" "$root/tests/pve-rules-recorded.test.yaml" "$root/tests/pve-rules-gap.test.yaml" "$work/"

# The rules exactly as committed, whatever their record holds, load in the real parser and raise no repair warning without repair data (silence is asserted in the other files).
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-committed.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-recorded.test.yaml --files=/work/pve-rules-gap.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-expected.test.yaml --files=/work/pve-rules-expected-default.test.yaml
