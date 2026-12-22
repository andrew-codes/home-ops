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
# The record of PVEStorageGuardSilent is empty as committed, with one commented example
# line. The recorded copy uncomments that line, so the test runs the line an operator adds.
sed 's/^\( *\)# \(or label_replace(label_replace(vector(1), "host", "pve-next"\)/\1\2/' "$work/rules.yaml" >"$work/rules-recorded.yaml"
if cmp -s "$work/rules.yaml" "$work/rules-recorded.yaml"; then
  echo "the example record line of PVEStorageGuardSilent was not found" >&2
  exit 1
fi
cp "$root/tests/pve-rules.test.yaml" "$root/tests/pve-rules-recorded.test.yaml" "$root/tests/pve-rules-gap.test.yaml" "$work/"

docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-recorded.test.yaml --files=/work/pve-rules-gap.test.yaml
