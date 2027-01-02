#!/usr/bin/env bash
# Runs the vmalert-tool unit tests for the rules in
# deployments/base/alerting/vmrules.yaml, the storage link rule
# (storage-link-vmrule.yaml), the door lock, license service, etcd backup and nightly
# backup, docs watch and windows-dev disk rules in deployments/production/alerting, and the home guard rules. The rules live in VMRule objects, which
# vmalert-tool cannot read, so the rule groups are extracted into a plain rules
# file first. Needs docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
vmrules="$root/../../deployments/base/alerting/vmrules.yaml"
door_lock_vmrule="$root/../../deployments/production/alerting/door-lock-vmrules.yaml"
license_service_vmrule="$root/../../deployments/production/alerting/license-service-vmrules.yaml"
home_guard_vmrule="$root/../../deployments/production/alerting/home-guard-vmrules.yaml"
etcd_backup_vmrule="$root/../../deployments/production/alerting/etcd-backup-vmrules.yaml"
nightly_backup_vmrule="$root/../../deployments/production/alerting/nightly-backup-vmrules.yaml"
docs_watch_vmrule="$root/../../deployments/production/alerting/docs-watch-vmrules.yaml"
windows_dev_disk_vmrule="$root/../../deployments/production/alerting/windows-dev-disk-vmrules.yaml"
storage_link_vmrule="$root/../../deployments/base/alerting/storage-link-vmrule.yaml"
ci_vmrule="$root/../../deployments/production/metrics/ci-monitoring/alerts.yaml"
# Keep in step with the VictoriaMetrics version in deployments/base/metrics/vmsingle.yaml.
image="victoriametrics/vmalert-tool:v1.156.0"
# yq runs in docker too, so a developer machine and CI read the YAML the same way.
yq_image="mikefarah/yq:4.54.3"

. "$root/../../packages/test-leftovers/leftovers.sh"
work="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
# mktemp -d is mode 0700; the container user must be able to read the mount.
chmod 755 "$work"

# vmrules.yaml holds several VMRule documents. Merge all their groups.
docker run --rm -i "$yq_image" ea '{"groups": [select(.kind == "VMRule") | .spec.groups[]]}' <"$vmrules" >"$work/base-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$door_lock_vmrule" >"$work/door-lock-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$license_service_vmrule" >"$work/license-service-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$home_guard_vmrule" >"$work/home-guard-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$etcd_backup_vmrule" >"$work/etcd-backup-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$nightly_backup_vmrule" >"$work/nightly-backup-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$docs_watch_vmrule" >"$work/docs-watch-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$windows_dev_disk_vmrule" >"$work/windows-dev-disk-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$storage_link_vmrule" >"$work/storage-link-rules.yaml"
docker run --rm -i "$yq_image" '{"groups": .spec.groups}' <"$ci_vmrule" >"$work/ci-rules.yaml"
cp "$root/tests/base-rules.test.yaml" "$root/tests/home-guard-rules.test.yaml" "$root/tests/door-lock-rules.test.yaml" \
  "$root/tests/license-service-rules.test.yaml" "$root/tests/etcd-backup-rules.test.yaml" \
  "$root/tests/nightly-backup-rules.test.yaml" "$root/tests/storage-link-rules.test.yaml" "$root/tests/ci-rules.test.yaml" \
  "$root/tests/docs-watch-rules.test.yaml" "$root/tests/windows-dev-disk-rules.test.yaml" "$work/"
node "$root/tests/restart-orders.cjs" >"$work/restart-orders.test.yaml"

docker run --rm -v "$work:/work:ro" -w /work "$image" \
  unittest --disableAlertgroupLabel --files=/work/base-rules.test.yaml --files=/work/door-lock-rules.test.yaml \
  --files=/work/license-service-rules.test.yaml --files=/work/etcd-backup-rules.test.yaml --files=/work/nightly-backup-rules.test.yaml \
  --files=/work/storage-link-rules.test.yaml --files=/work/restart-orders.test.yaml --files=/work/home-guard-rules.test.yaml \
  --files=/work/ci-rules.test.yaml --files=/work/docs-watch-rules.test.yaml --files=/work/windows-dev-disk-rules.test.yaml
