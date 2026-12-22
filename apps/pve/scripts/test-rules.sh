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
entry='or label_replace(label_replace(vector(1), "host", "pve-next", "", ""), "nic", "nic1", "", "")'
# The filter below deletes every line shaped like an entry, so a malformed entry in the
# committed file must stop the run here instead of vanishing from both variants.
if grep -E 'label_replace\(vector\(1\)' "$work/rules.yaml" | grep -vE '^ *(# )?or label_replace\(label_replace\(vector\(1\), "host", "[^"]+", "", ""\), "nic", "[^"]+", "", ""\)$'; then
  echo "a line of the record of PVEStorageGuardSilent is malformed" >&2
  exit 1
fi
grep -q 'vector(1) < 0' "$work/rules.yaml" || { echo "the record of PVEStorageGuardSilent was not found" >&2; exit 1; }
grep -vE '^ *(# )?or label_replace\(label_replace\(vector\(1\), "host"' "$work/rules.yaml" >"$work/rules-empty.yaml"
sed "s/^\( *\)vector(1) < 0\$/&\n\1$entry/" "$work/rules-empty.yaml" >"$work/rules-recorded.yaml"
grep -qF "$entry" "$work/rules-recorded.yaml" || { echo "the record line was not added" >&2; exit 1; }
cp "$root/tests/pve-rules-committed.test.yaml" "$root/tests/pve-rules.test.yaml" "$root/tests/pve-rules-recorded.test.yaml" "$root/tests/pve-rules-gap.test.yaml" "$work/"

# The rules as committed, whatever their record holds, load and keep a healthy guard quiet.
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-committed.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules.test.yaml
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/pve-rules-recorded.test.yaml --files=/work/pve-rules-gap.test.yaml
