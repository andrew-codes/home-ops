#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2015,SC2155
# Backup gate: may a volume in the Velero offsite scope move yet?
#
# Velero only snapshots PVCs on truenas-iscsi, so offsite coverage of a volume
# can only start after it moves. The gate therefore checks, read-only, that the
# machinery is on and, once a first volume is on iSCSI, that it really works:
#
#   1. Kustomization `velero` is not suspended and is Ready.
#   2. Every BackupStorageLocation is Available.
#   3. The Schedule `velero-offsite` exists and is not paused.
#   4. If a PVC with the offsite label already sits on truenas-iscsi, then a
#      completed backup holds a completed DataUpload for it. This is the proof
#      that the first moved volume really reached the bucket, and it blocks the
#      next one until it did.
#
#   velero-gate.sh            # prints PASS or FAIL per check, exit 1 on a FAIL
#
# It changes nothing. Turn Velero on first (README: infrastructure/base/velero).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
for a in "$@"; do
  [ "$a" = -h ] || [ "$a" = --help ] && {
    sed -n '2,19p' "${BASH_SOURCE[0]}"
    exit 0
  }
done

VELERO_NS="${VELERO_NS:-velero}"
SCHEDULE="${SCHEDULE:-velero-offsite}"
LABEL="backup.smith-simms.family/offsite=true"
need_cmd "$KUBECTL"

ks_suspended="$(k -n "$NS" get kustomization velero -o 'jsonpath={.spec.suspend}' 2>/dev/null)"
ks_ready="$(k -n "$NS" get kustomization velero -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)"
if [ "$ks_suspended" = true ] || [ -z "$ks_ready" ]; then
  fail "Kustomization velero is suspended or missing: the captain has not turned Velero on"
elif [ "$ks_ready" != True ]; then
  fail "Kustomization velero is not Ready"
else
  pass "Kustomization velero is on and Ready"
fi

phases="$(k -n "$VELERO_NS" get backupstoragelocations.velero.io -o 'jsonpath={range .items[*]}{.status.phase}{"\n"}{end}' 2>/dev/null)"
if [ -n "$phases" ] && ! printf '%s\n' "$phases" | grep -qv '^Available$'; then
  pass "BackupStorageLocation is Available"
else
  fail "BackupStorageLocation is not Available (got: ${phases:-none})"
fi

paused="$(k -n "$VELERO_NS" get schedules.velero.io "$SCHEDULE" -o 'jsonpath={.spec.paused}' 2>/dev/null)"
if k -n "$VELERO_NS" get schedules.velero.io "$SCHEDULE" >/dev/null 2>&1 && [ "$paused" != true ]; then
  pass "Schedule $SCHEDULE exists and is not paused"
else
  fail "Schedule $SCHEDULE is missing or paused"
fi

# Labelled PVCs that already live on iSCSI.
moved="$(k -n "$NS" get pvc -l "$LABEL" -o 'jsonpath={range .items[?(@.spec.storageClassName=="truenas-iscsi")]}{.metadata.name}{"\n"}{end}' 2>/dev/null)"
if [ -z "$moved" ]; then
  note "no offsite-labelled PVC is on truenas-iscsi yet: this is the first Velero-scope move, so there is no backup to check"
else
  for pvc in $moved; do
    done_count="$(k -n "$VELERO_NS" get datauploads.velero.io \
      -o "jsonpath={range .items[?(@.spec.sourcePVC==\"$pvc\")]}{.status.phase}{\"\\n\"}{end}" 2>/dev/null | grep -c '^Completed$')"
    if [ "${done_count:-0}" -ge 1 ]; then
      pass "PVC $pvc has a Completed Velero DataUpload"
    else
      fail "PVC $pvc is on truenas-iscsi but has no Completed Velero DataUpload: run 'migrate-volume.sh <unit> backup-check' first"
    fi
  done
fi

[ "$FAILED" = 0 ] && {
  echo "PASS: velero gate"
  exit 0
}
echo "FAIL: velero gate" >&2
exit 1
