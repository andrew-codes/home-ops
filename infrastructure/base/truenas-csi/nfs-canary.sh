#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2029
# Canary for the truenas-nfs StorageClass. Run it once before the first real NFS
# volume. Captain-run: it creates a namespace, a PVC and two pods in the cluster.
#
#   nfs-canary.sh             # cluster checks only
#   nfs-canary.sh --dry-run   # print the manifests, change nothing
#
# Also check the snapshot task and the dataset on TrueNAS:
#   TRUENAS_SSH="$(op read op://home-ops/truenas/username)@10.5.90.74" nfs-canary.sh
#
# It proves: the PVC binds (ReadWriteMany), two pods share the volume, a
# non-root pod with fsGroup can write, a root-owned file stays root-owned
# (no_root_squash), the live mount options include hard and NFSv4.1, an online
# expand works, and (with TRUENAS_SSH) the driver made a snapshot task for the
# new dataset and the dataset survives the PVC delete (reclaim Retain).
# Prints PASS or FAIL per check. Safe to re-run: it deletes the namespace first
# and at the end. Each run leaves one orphan dataset fast/nfs/pvc-<uid> (Retain);
# the script prints it so you can remove it on TrueNAS.
set -uo pipefail

NS="${NS:-nfs-canary}"
KUBECTL="${KUBECTL:-kubectl}"
DRY_RUN=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help)
      sed -n '3,19p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
  esac
done
failed=0
pass() { echo "PASS: $*"; }
fail() {
  echo "FAIL: $*" >&2
  failed=1
}
kc() { "$KUBECTL" -n "$NS" "$@"; }

manifests() {
  cat <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: shared
spec:
  accessModes: [ReadWriteMany]
  storageClassName: truenas-nfs
  resources:
    requests:
      storage: 1Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: writer
spec:
  restartPolicy: Never
  securityContext: {runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000}
  containers:
    - name: c
      image: busybox:1.37
      command: ["sh", "-c", "sleep 3600"]
      volumeMounts: [{name: data, mountPath: /data}]
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: shared}
---
apiVersion: v1
kind: Pod
metadata:
  name: reader
spec:
  restartPolicy: Never
  containers:
    - name: c
      image: busybox:1.37
      command: ["sh", "-c", "sleep 3600"]
      securityContext: {runAsUser: 0}
      volumeMounts: [{name: data, mountPath: /data}]
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: shared}
YAML
}

if [ "$DRY_RUN" = 1 ]; then
  manifests
  exit 0
fi

command -v "$KUBECTL" >/dev/null || {
  echo "FAIL: $KUBECTL not found" >&2
  exit 1
}
# Before anything is made: a refused login would otherwise show up only after the
# volume exists, as a missing snapshot task and a missing dataset.
if [ -n "${TRUENAS_SSH:-}" ] && ! ssh "$TRUENAS_SSH" true; then
  echo "FAIL: could not log in to TrueNAS as '$TRUENAS_SSH'; nothing was created (see --help)" >&2
  exit 1
fi
"$KUBECTL" delete namespace "$NS" --ignore-not-found --wait=true >/dev/null
"$KUBECTL" create namespace "$NS" >/dev/null
manifests | kc apply -f - >/dev/null

if kc wait pvc/shared --for=jsonpath='{.status.phase}'=Bound --timeout=180s >/dev/null 2>&1; then pass "PVC binds on truenas-nfs (ReadWriteMany)"; else
  fail "PVC did not bind: kubectl -n $NS describe pvc shared"
  exit 1
fi
pv="$(kc get pvc shared -o 'jsonpath={.spec.volumeName}')"
dataset="fast/nfs/$pv"

for p in writer reader; do
  if kc wait "pod/$p" --for=condition=Ready --timeout=180s >/dev/null 2>&1; then pass "pod $p mounts the volume"; else
    fail "pod $p is not Ready (mount problem): kubectl -n $NS describe pod $p"
    exit 1
  fi
done

kc exec writer -- sh -c 'echo hello > /data/from-writer && id -u > /data/writer-uid' >/dev/null 2>&1 && pass "a non-root pod with fsGroup writes" || fail "the non-root pod could not write"
[ "$(kc exec reader -- cat /data/from-writer 2>/dev/null)" = hello ] && pass "a second pod reads what the first wrote (ReadWriteMany)" || fail "the second pod cannot see the first pod's file"
kc exec reader -- sh -c 'touch /data/root-file' >/dev/null 2>&1
owner="$(kc exec reader -- stat -c %u /data/root-file 2>/dev/null)"
[ "$owner" = 0 ] && pass "a root-owned file stays root-owned (no_root_squash)" || fail "root-owned file shows uid '$owner' (expected 0): nfs.rootSquash did not take effect"

mounts="$(kc exec reader -- sh -c "grep ' /data ' /proc/mounts" 2>/dev/null)"
echo "INFO: live mount: $mounts"
case "$mounts" in *nfs4*) pass "mounted as NFSv4" ;; *) fail "not NFSv4" ;; esac
case "$mounts" in *vers=4.1* | *minorversion=1*) pass "NFSv4.1 negotiated" ;; *) fail "NFSv4.1 not in the mount options" ;; esac
case "$mounts" in *hard*) pass "hard mount" ;; *) fail "mount is not hard (class mountOptions not applied)" ;; esac

kc patch pvc shared --type merge -p '{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}' >/dev/null
sleep 20
cap="$(kc get pvc shared -o 'jsonpath={.status.capacity.storage}')"
[ "$cap" = 2Gi ] && pass "online expand to 2Gi" || fail "expand did not finish (capacity '$cap')"

if [ -n "${TRUENAS_SSH:-}" ]; then
  tasks="$(ssh "$TRUENAS_SSH" "sudo midclt call pool.snapshottask.query '[[\"dataset\",\"=\",\"$dataset\"]]'" 2>/dev/null)"
  case "$tasks" in
    *'"dataset"'*) pass "TrueNAS has a snapshot task for $dataset" ;;
    *) fail "no snapshot task for $dataset (the class needs snapshot.schedule): $tasks" ;;
  esac
else
  echo "SKIP: snapshot task check (set TRUENAS_SSH, see --help)"
fi

"$KUBECTL" delete namespace "$NS" --wait=true >/dev/null
if [ -n "${TRUENAS_SSH:-}" ]; then
  if ssh "$TRUENAS_SSH" "zfs list -H -o name $dataset" >/dev/null 2>&1; then pass "dataset $dataset stays after the PVC is deleted (Retain)"; else fail "dataset $dataset is gone"; fi
fi
echo "Orphan to remove by hand on TrueNAS (dataset, share and snapshot task): $dataset"
if [ "$failed" = 0 ]; then echo "PASS: truenas-nfs canary"; else
  echo "FAIL: truenas-nfs canary" >&2
  exit 1
fi
