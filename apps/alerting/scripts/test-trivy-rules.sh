#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
. "$root/packages/test-leftovers/leftovers.sh"
work="$(mktemp -d)"
chmod 755 "$work"
docker run --rm -i mikefarah/yq:4.54.3 '{"groups": .spec.groups}' \
  <"$root/deployments/production/alerting/trivy-vmrules.yaml" >"$work/trivy-rules.yaml"
cp "$root/apps/alerting/tests/trivy-rules.test.yaml" "$work/"
python3 "$root/apps/alerting/scripts/test-trivy-bounded.py" > "$work/trivy-bounded.test.json"
docker run --rm -v "$work:/work:ro" -w /work victoriametrics/vmalert-tool:v1.156.0 \
  unittest --disableAlertgroupLabel --files=/work/trivy-rules.test.yaml,/work/trivy-bounded.test.json
