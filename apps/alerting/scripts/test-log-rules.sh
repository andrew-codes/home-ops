#!/usr/bin/env bash
# Tests the LogsQL rules in deployments/production/alerting/ps5-vmrules.yaml, which
# the logs vmalert evaluates against VictoriaLogs. vmalert-tool cannot run LogsQL
# rules, so the rule expressions run against a real VictoriaLogs instead
# (tests/log-rules.cjs), and vmalert checks that it loads the group. Needs docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
vmrule="$root/../../deployments/production/alerting/ps5-vmrules.yaml"
# Keep in step with the VictoriaLogs version in deployments/base/logs/vlsingle.yaml.
victorialogs_image="victoriametrics/victoria-logs:v1.54.0"
# Keep in step with the vmalert version the VictoriaMetrics operator deploys
# (the VM_METRICS_VERSION default of the vm-operator release, v0.75.2 in production).
vmalert_image="victoriametrics/vmalert:v1.155.0"
yq_image="mikefarah/yq:4.54.3"

work="$(mktemp -d)"
run="log-rules-$$"
cleanup() {
  docker rm -fv "$run" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"

docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$vmrule" >"$work/ps5-rules.yaml"
docker run --rm -i "$yq_image" -o=json '.spec.groups[0]' <"$vmrule" >"$work/ps5-group.json"

echo "vmalert loads the rules"
docker run --rm -v "$work:/work:ro" "$vmalert_image" -dryRun -rule=/work/ps5-rules.yaml

# The fixture's log lines are dated in the past, beyond the default retention of 7 days.
docker run -d --name "$run" -p 127.0.0.1::9428 "$victorialogs_image" -retentionPeriod=100y >/dev/null
port="$(docker port "$run" 9428/tcp | head -1 | sed 's/.*://')"
for _ in $(seq 60); do
  if curl -sf "http://127.0.0.1:$port/health" >/dev/null; then break; fi
  sleep 1
done
node "$root/tests/log-rules.cjs" "http://127.0.0.1:$port" "$work/ps5-group.json"
