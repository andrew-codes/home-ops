#!/usr/bin/env bash
# Runs the vmalert-tool unit tests for the home guard alert. The rules live in a
# VMRule, which vmalert-tool cannot read, so the rule groups are extracted into
# a plain rules file first. Needs docker.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
vmrule="$here/../../../../deployments/production/alerting/home-guard-vmrules.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmalert-tool:v1.156.0"
yq_image="mikefarah/yq:4.54.3"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
chmod 755 "$work"

docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$vmrule" >"$work/home-guard-rules.yaml"
cp "$here/home-guard-rules.test.yaml" "$work/"

docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/home-guard-rules.test.yaml
