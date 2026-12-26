#!/usr/bin/env bash
# Unit-tests deployments/production/alerting/windows-ci-vmrules.yaml with
# vmalert-tool: it feeds the series in tests/alerts.test.yaml to the rules and checks
# which alerts fire. Needs docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmalert-tool:v1.156.0"
yq_image="mikefarah/yq:4.54.3"

. "$root/../../packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"

# The tests assert which alerts fire and on which host, not their words, which the
# annotations would make them repeat.
docker run --rm -i "$yq_image" '{"groups": .spec.groups} | del(.groups[].rules[].annotations)' \
  <"$root/../../deployments/production/alerting/windows-ci-vmrules.yaml" >"$work/rules.yaml"
cp "$root/tests/alerts.test.yaml" "$work/"
docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/alerts.test.yaml
