#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
chmod 755 "$work"
docker run --rm -i mikefarah/yq:4.54.3 '{"groups": .spec.groups}' \
  <"$root/deployments/production/alerting/trivy-vmrules.yaml" >"$work/trivy-rules.yaml"
cp "$root/apps/alerting/tests/trivy-rules.test.yaml" "$work/"
cp "$root/apps/alerting/tests/trivy-rules-after-date.test.yaml" "$work/"
python3 "$root/apps/alerting/scripts/test-trivy-bounded.py" > "$work/trivy-bounded.test.json"
python3 "$root/apps/alerting/scripts/test-trivy-pairs.py" before > "$work/trivy-pairs-before.test.json"
python3 "$root/apps/alerting/scripts/test-trivy-pairs.py" after > "$work/trivy-pairs-after.test.json"
# Stand-in for the after-date branch: vmalert-tool cannot evaluate the 2027 dates in reasonable time, so the
# copy replaces each pause date with 120 seconds of test time.
sed -E 's/vector\(time\(\)\) < [0-9]+\)/vector(time()) < 120)/g' "$work/trivy-rules.yaml" >"$work/trivy-rules-after-date.yaml"
docker run --rm -v "$work:/work:ro" -w /work victoriametrics/vmalert-tool:v1.156.0 \
  unittest --disableAlertgroupLabel --files=/work/trivy-rules.test.yaml,/work/trivy-bounded.test.json,/work/trivy-pairs-before.test.json,/work/trivy-rules-after-date.test.yaml,/work/trivy-pairs-after.test.json
