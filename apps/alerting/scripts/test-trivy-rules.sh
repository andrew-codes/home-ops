#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
. "$root/packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
chmod 755 "$work"
docker run --rm -i mikefarah/yq:4.54.3 '{"groups": .spec.groups}' \
  <"$root/deployments/production/alerting/trivy-vmrules.yaml" >"$work/trivy-rules.yaml"
cp "$root/apps/alerting/tests/trivy-rules.test.yaml" "$work/"
python3 "$root/apps/alerting/scripts/test-trivy-bounded.py" > "$work/trivy-bounded.test.json"
python3 "$root/apps/alerting/scripts/test-trivy-pairs.py" before "$work/trivy-rules.yaml" > "$work/trivy-pairs-before.test.json"
python3 "$root/apps/alerting/scripts/test-trivy-pairs.py" between "$work/trivy-rules.yaml" > "$work/trivy-pairs-between.test.json"
python3 "$root/apps/alerting/scripts/test-trivy-pairs.py" after "$work/trivy-rules.yaml" > "$work/trivy-pairs-after.test.json"
# Stand-in for the after-date branch: vmalert-tool cannot evaluate the 2027 dates in reasonable time, so the
# copy replaces each pause date with 120 seconds of test time. The between-dates copy replaces only the January date.
# Only the approved timestamps are replaced (2027-01-31 and 2027-03-31, 00:00 America/New_York), so a moved date
# stays in the future and its "fires after" cases fail.
sed -E 's/vector\(time\(\)\) < 1801371600\)/vector(time()) < 120)/g' "$work/trivy-rules.yaml" >"$work/trivy-rules-between-dates.yaml"
sed -E 's/vector\(time\(\)\) < (1801371600|1806465600)\)/vector(time()) < 120)/g' "$work/trivy-rules.yaml" >"$work/trivy-rules-after-date.yaml"
docker run --rm -v "$work:/work:ro" -w /work victoriametrics/vmalert-tool:v1.156.0 \
  unittest --disableAlertgroupLabel --files=/work/trivy-rules.test.yaml,/work/trivy-bounded.test.json,/work/trivy-pairs-before.test.json,/work/trivy-pairs-between.test.json,/work/trivy-pairs-after.test.json
