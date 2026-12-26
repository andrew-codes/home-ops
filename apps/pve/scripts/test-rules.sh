#!/usr/bin/env bash
# Unit-tests deployments/production/alerting/pve-vmrules.yaml with vmalert-tool: it
# feeds the series in tests/pve-rules.test.yaml to the rules and checks which alerts
# fire. Needs docker and python3.
#
#   bash apps/pve/scripts/test-rules.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
vmrule="$root/../../deployments/production/alerting/pve-vmrules.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmalert-tool:v1.156.0"
# yq runs in docker too, so a developer machine and CI read the YAML the same way.
yq_image="mikefarah/yq:4.54.3"

. "$root/../../packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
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
# The rules of the expected nodes hold a Flux substitution for the private host name of a node
# (deployments/production/pve-expected-nodes). Both cases are rendered by the Flux CLI at the
# version of the controllers (clusters/production/default/gotk-components.yaml), from the
# Kustomization in clusters/production/apps.yaml, so the committed substitution settings are what
# is tested: without the secret, where Flux applies the rule's default, and with a made-up name
# (the secret cannot be read offline, so an in-line variable of the same name stands in for it).
flux_image="ghcr.io/fluxcd/flux-cli:v2.9.5"
repo="$(cd "$root/../.." && pwd)"
apps="$repo/clusters/production/apps.yaml"
docker run --rm -i "$yq_image" 'select(.kind == "Kustomization" and .metadata.name == "pve-expected-nodes")' <"$apps" >"$work/expected-ks.yaml"
[ -s "$work/expected-ks.yaml" ] || { echo "the pve-expected-nodes Kustomization was not found" >&2; exit 1; }
docker run --rm -i "$yq_image" '.spec.postBuild.substitute.PVE_EXPECTED_NODE_2 = "second-node"' <"$work/expected-ks.yaml" >"$work/expected-ks-named.yaml"
# Flux writes beside the manifests while it builds, so it gets a copy.
cp -r "$repo/deployments/production/pve-expected-nodes" "$work/expected-manifests"
chmod -R a+rwX "$work/expected-manifests"
render() {
  docker run --rm -v "$work:/work" -w /work "$flux_image" \
    build kustomization pve-expected-nodes -n default --dry-run \
    --path expected-manifests --kustomization-file "/work/$1"
}
render expected-ks-named.yaml | docker run --rm -i "$yq_image" '{"groups": .spec.groups}' >"$work/rules-expected.yaml"
render expected-ks.yaml | docker run --rm -i "$yq_image" '{"groups": .spec.groups}' >"$work/rules-expected-default.yaml"
# A placeholder left unresolved would become a literal host label no node has, so the default would not be the quiet pve-next, and neither render may keep one.
! grep -q '\${' "$work/rules-expected.yaml" "$work/rules-expected-default.yaml" || { echo "a Flux substitution was not applied" >&2; exit 1; }
cp "$root/tests/pve-rules-expected.test.yaml" "$root/tests/pve-rules-expected-default.test.yaml" \
  "$root/tests/pve-node-membership.test.yaml" "$root/tests/pve-node-membership-default.test.yaml" "$work/"

cp "$root/tests/pve-rules-committed.test.yaml" "$root/tests/pve-rules.test.yaml" "$root/tests/pve-rules-recorded.test.yaml" "$root/tests/pve-rules-gap.test.yaml" "$work/"

# The rules exactly as committed, whatever their record holds, load in the real parser and raise no repair warning without repair data (silence is asserted in the other files).
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-committed.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-recorded.test.yaml --files=/work/pve-rules-gap.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-expected.test.yaml --files=/work/pve-rules-expected-default.test.yaml \
  --files=/work/pve-node-membership.test.yaml --files=/work/pve-node-membership-default.test.yaml

# The bounded check of PVENVMeHealthMetricsMissing (tests/nvme_heartbeat_cases.py) runs every push
# history of two named nodes and an unnamed host, for each state of the secret, against both rule
# files together, so a node raised by both or by neither is caught. It asserts which hosts fire, not
# the alert text, which the example tests own, so it reads copies without annotations.
for rules in rules rules-expected rules-expected-default; do
  docker run --rm -i "$yq_image" 'del(.groups[].rules[].annotations)' <"$work/$rules.yaml" >"$work/${rules/rules/rules-nvme}.yaml"
done
python3 "$root/tests/nvme_heartbeat_cases.py" named >"$work/pve-rules-nvme-cases-named.test.yaml"
python3 "$root/tests/nvme_heartbeat_cases.py" default >"$work/pve-rules-nvme-cases-default.test.yaml"
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-nvme-cases-named.test.yaml --files=/work/pve-rules-nvme-cases-default.test.yaml
