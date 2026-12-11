#!/bin/sh
# Restore check for the Velero offsite backup.
#
# Restores the newest completed backup of the `velero-offsite` schedule into a scratch
# namespace (so it never touches the live PVCs), reads every restored volume
# from a read-only pod, and checks that each expected PVC came back with files
# in it. Then it deletes the scratch namespace.
#
# Needs the `velero` and `kubectl` CLIs pointed at the cluster, and a Velero
# install that is on (the Kustomization `velero` not suspended).
#
#   restore-check.sh                  # newest backup of the offsite schedule
#   restore-check.sh <backup name>    # a specific backup
#
# The restore creates new PVCs through the CSI driver, so each run leaves orphan
# zvols under fast/k8s (the StorageClass reclaim policy is Retain). The script
# prints their PV names at the end for the captain to clean up on TrueNAS.
set -eu

# The chart names a schedule <release>-<key>, so the `offsite` key is velero-offsite.
SCHEDULE="${SCHEDULE:-velero-offsite}"
SCRATCH_NS="${SCRATCH_NS:-velero-restore-check}"
SOURCE_NS="${SOURCE_NS:-default}"
VELERO_NS="${VELERO_NS:-velero}"
TIMEOUT="${TIMEOUT:-3600s}"
# The PVCs the schedule is meant to cover are the ones with the label
# backup.smith-simms.family/offsite in deployments/: zwave, mqtt-data,
# homebox-data, golinks-data, couch-colors-votes, ps5-config and
# home-assistant-app-daemon-config. During the move to truenas-iscsi only the
# labelled PVCs that already sit on that class have a CSI snapshot, so the
# default is exactly those. Set EXPECTED_PVCS to override it.
if [ -z "${EXPECTED_PVCS:-}" ]; then
  EXPECTED_PVCS="$(kubectl -n "$SOURCE_NS" get pvc -l backup.smith-simms.family/offsite=true \
    -o jsonpath='{range .items[?(@.spec.storageClassName=="truenas-iscsi")]}{.metadata.name}{" "}{end}')"
fi
[ -n "$EXPECTED_PVCS" ] || { echo "FAIL: no offsite-labelled PVC is on truenas-iscsi yet" >&2; exit 1; }
echo "Expecting: $EXPECTED_PVCS"

backup="${1:-}"
if [ -z "$backup" ]; then
  backup="$(kubectl -n "$VELERO_NS" get backups.velero.io \
    -l "velero.io/schedule-name=$SCHEDULE" \
    -o jsonpath='{range .items[?(@.status.phase=="Completed")]}{.metadata.creationTimestamp} {.metadata.name}{"\n"}{end}' |
    sort | tail -n 1 | cut -d' ' -f2)"
fi
[ -n "$backup" ] || { echo "FAIL: no completed backup of schedule '$SCHEDULE'" >&2; exit 1; }
echo "Backup: $backup"

if kubectl get namespace "$SCRATCH_NS" >/dev/null 2>&1; then
  echo "FAIL: namespace $SCRATCH_NS already exists; delete it first" >&2
  exit 1
fi

restore="restore-check-$(date -u +%Y%m%d%H%M%S)"
cleanup() {
  echo "Cleaning up: deleting namespace $SCRATCH_NS"
  kubectl delete namespace "$SCRATCH_NS" --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "Restoring into $SCRATCH_NS as $restore (this downloads the data from the bucket)"
velero restore create "$restore" --namespace "$VELERO_NS" \
  --from-backup "$backup" \
  --namespace-mappings "$SOURCE_NS:$SCRATCH_NS" \
  --include-resources persistentvolumeclaims,persistentvolumes \
  --wait

phase="$(kubectl -n "$VELERO_NS" get restores.velero.io "$restore" -o jsonpath='{.status.phase}')"
if [ "$phase" != "Completed" ]; then
  echo "FAIL: restore $restore ended as '$phase'. Run: velero restore logs $restore" >&2
  exit 1
fi

failed=0
for pvc in $EXPECTED_PVCS; do
  if ! kubectl -n "$SCRATCH_NS" get pvc "$pvc" >/dev/null 2>&1; then
    echo "FAIL: PVC $pvc was not restored" >&2
    failed=1
    continue
  fi
  pod="check-$pvc"
  kubectl -n "$SCRATCH_NS" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $pod
spec:
  restartPolicy: Never
  containers:
    - name: check
      image: busybox:1.37
      command: ["sh", "-c", "find /data -type f -not -path '/data/lost+found/*' | wc -l"]
      volumeMounts:
        - name: data
          mountPath: /data
          readOnly: true
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: $pvc
        readOnly: true
YAML
  if ! kubectl -n "$SCRATCH_NS" wait pod "$pod" \
    --for=jsonpath='{.status.phase}'=Succeeded --timeout="$TIMEOUT" >/dev/null; then
    echo "FAIL: reading PVC $pvc did not finish" >&2
    failed=1
    continue
  fi
  files="$(kubectl -n "$SCRATCH_NS" logs "$pod" | tail -n 1)"
  if [ "${files:-0}" -lt 1 ]; then
    echo "FAIL: PVC $pvc restored but holds no files" >&2
    failed=1
  else
    echo "OK:   PVC $pvc restored with $files file(s)"
  fi
done

echo "Orphan PVs to remove on TrueNAS (zvols under fast/k8s) after this check:"
kubectl get pv -o jsonpath="{range .items[?(@.spec.claimRef.namespace==\"$SCRATCH_NS\")]}{.metadata.name}{\"\\n\"}{end}"

[ "$failed" -eq 0 ] || exit 1
echo "PASS: backup $backup restores every expected volume"
