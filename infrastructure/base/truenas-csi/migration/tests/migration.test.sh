#!/usr/bin/env bash
# Tests for the volume migration scripts. Nothing here touches a cluster:
# kubectl is a stub, and every phase that changes something runs with --dry-run.
#
#   infrastructure/base/truenas-csi/migration/tests/migration.test.sh
#
# Needs bash, awk and yq. Prints PASS or FAIL per case, exits 1 on any FAIL.
set -uo pipefail
TESTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIG="$(cd "$TESTS/.." && pwd)"
export REPO_ROOT="${REPO_ROOT:-$(cd "$MIG/../../../.." && pwd)}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
bad=0
t() { # description command...
  local d="$1"
  shift
  if "$@" >"$WORK/out" 2>&1; then echo "PASS: $d"; else
    echo "FAIL: $d"
    sed 's/^/    /' "$WORK/out" | head -20
    bad=1
  fi
}

# A kubectl stub: answers the few reads the dry-run phases make, ignores the rest.
cat >"$WORK/kubectl" <<'STUB'
#!/usr/bin/env bash
args="$*"
case "$args" in
  *"get pvc"*storageClassName*) echo "${STUB_CLASS:-nfs}" ;;
  *"get pvc"*volumeName*) echo pvc-old ;;
  *"get pvc"*"requests.storage"*) echo 5Gi ;;
  *"get pvc"*accessModes*) echo ReadWriteMany ;;
  *"get pv "*"nfs.server"*) echo 10.5.113.53 ;;
  *"get pv "*"nfs.path"*) echo /volume1/k8s-data/old ;;
  *"get pv "*"local.path"*) echo "${STUB_LOCAL:-}" ;;
  *"get pv "*reclaim*) echo Retain ;;
  *"get "*lastHandledReconcileAt*) echo "${STUB_KS_HANDLED:-100}" ;;
  *"get "*message*) echo "${STUB_KS_MSG:-}" ;;
  *"get "*Stalled*) echo "${STUB_STALLED:-}" ;;
  *"get "*status*) echo "${STUB_KS_READY:-True}" ;;
  *"strategy.type"*) echo "${STUB_STRATEGY:-RollingUpdate}" ;;
  *".spec.replicas"*) echo 1 ;;
esac
exit 0
STUB
chmod +x "$WORK/kubectl"
export KUBECTL="$WORK/kubectl" MIGRATE_STATE_DIR="$WORK/state"

# shellcheck source=../lib.sh
. "$MIG/lib.sh"
# shellcheck source=../volumes.sh
. "$MIG/volumes.sh"

eq() { [ "$1" = "$2" ] || {
  echo "got '$1', want '$2'"
  return 1
}; }

t "to_bytes 500Gi" eq "$(to_bytes 500Gi)" 536870912000
t "to_bytes 10Gi" eq "$(to_bytes 10Gi)" 10737418240
t "to_bytes rejects junk" bash -c ". '$MIG/lib.sh'; ! to_bytes 5Xi"

cat >"$WORK/multi.yaml" <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata:
  name: mqtt-config
data:
  a: b
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: first
  labels:
    x: y
spec:
  resources:
    requests:
      storage: 5Gi
  accessModes:
    - ReadWriteOnce
  storageClassName: truenas-iscsi
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: second
spec:
  resources:
    requests:
      storage: 1Gi
  accessModes:
    - ReadWriteMany
  storageClassName: nfs
YAML
doc="$(pvc_doc "$WORK/multi.yaml" second)"
t "pvc_doc picks the right document" eq "$(doc_field "$doc" storageClassName)" nfs
t "pvc_doc size" eq "$(doc_field "$doc" storage)" 1Gi
t "doc_access_mode" eq "$(doc_access_mode "$doc")" ReadWriteMany
t "pvc_doc ignores a ConfigMap" eq "$(pvc_doc "$WORK/multi.yaml" mqtt-config)" ""

# The table matches the repo.
for u in "${VOLUME_ORDER[@]}" "${MADE_ON_ISCSI[@]}"; do
  load_volume "$u" || {
    t "unit $u loads" false
    continue
  }
  if [ -n "$V_MANIFEST" ]; then
    t "$u: manifest exists" test -f "$REPO_ROOT/$V_MANIFEST"
    for p in $V_PVCS; do
      t "$u: manifest has PVC $p" test -n "$(pvc_doc "$REPO_ROOT/$V_MANIFEST" "$p")"
    done
  fi
  t "$u: Flux Kustomization $V_KUSTOMIZATION is in apps.yaml" grep -qx "  name: $V_KUSTOMIZATION" "$REPO_ROOT/clusters/production/apps.yaml"
  if [ -n "$V_GITCHECK" ]; then t "$u: git check file exists" test -f "$REPO_ROOT/$V_GITCHECK"; fi
done
load_volume home-assistant-config
t "home-assistant-config is a static NFS unit (ReadWriteMany, no class)" eq "$V_STATIC_PV|$V_NEW_CLASS|$V_NEW_ACCESS" "home-assistant-config-truenas||ReadWriteMany"
d="$(kind_doc "$REPO_ROOT/$V_MANIFEST" PersistentVolume "$V_STATIC_PV")"
t "its PV is NFS on TrueNAS, retained, bound to the claim" eq "$(printf '%s' "$d" | yq -r '.spec.nfs.server + " " + .spec.nfs.path + " " + .spec.persistentVolumeReclaimPolicy + " " + .spec.claimRef.name')" "10.5.90.74 /mnt/fast/nfs/home-assistant-config Retain home-assistant-config"
t "its PVC is bound by volumeName with an empty class" eq "$(pvc_doc "$REPO_ROOT/$V_MANIFEST" home-assistant-config | yq -r '.spec.volumeName + "|" + .spec.storageClassName + "|" + .spec.accessModes[0]')" "home-assistant-config-truenas||ReadWriteMany"

# The Velero units carry the label in the repo (labels land with each move, so
# only check the ones whose manifest already says truenas-iscsi).
for u in "${VOLUME_ORDER[@]}" "${MADE_ON_ISCSI[@]}"; do
  load_volume "$u"
  [ "$V_VELERO" = yes ] || continue
  for p in $V_VELERO_PVCS; do
    d="$(pvc_doc "$REPO_ROOT/$V_MANIFEST" "$p")"
    if [ "$(doc_field "$d" storageClassName)" = truenas-iscsi ]; then
      t "$u: migrated PVC $p has the Velero label" bash -c "printf '%s' '$d' | grep -q 'backup.smith-simms.family/offsite: \"true\"'"
    fi
  done
done

# --- dry runs ----------------------------------------------------------------

run() { "$MIG/migrate-volume.sh" "$@" --dry-run --yes; }

mkdir -p "$WORK/state/remodel-gallery-captures"
cat >"$WORK/state/remodel-gallery-captures/remodel-gallery-captures.env" <<'ENV'
OLD_PV='pvc-old'
SRC_KIND='nfs'
SRC_NFS_SERVER='10.5.113.53'
SRC_NFS_PATH='/volume1/k8s-data-production/old'
OLD_CLASS='nfs'
OLD_SIZE='100Gi'
OLD_MODE='ReadWriteMany'
ENV

run remodel-gallery-captures quiesce >"$WORK/quiesce.out" 2>&1
t "quiesce suspends the Kustomization" grep -q 'patch kustomization remodel-gallery.*"suspend":true' "$WORK/quiesce.out"
t "quiesce scales to 0" grep -q 'scale deployment/remodel-gallery --replicas=0' "$WORK/quiesce.out"

run remodel-gallery-captures swap >"$WORK/swap.out" 2>&1
t "swap deletes the old PVC" grep -q 'delete pvc remodel-gallery-captures' "$WORK/swap.out"
t "swap never deletes a PV" bash -c "! grep -E 'delete (pv|persistentvolume) ' '$WORK/swap.out'"
t "swap applies the PVC document of the manifest" bash -c "grep -q 'kind: PersistentVolumeClaim' '$WORK/swap.out' && grep -q 'name: remodel-gallery-captures' '$WORK/swap.out'"

mkdir -p "$WORK/state/grafana"
cp "$WORK/state/remodel-gallery-captures/remodel-gallery-captures.env" "$WORK/state/grafana/grafana.env"
run grafana swap >"$WORK/grafswap.out" 2>&1
t "grafana PVC is generated as truenas-iscsi RWO with Helm ownership" bash -c "grep -q 'storageClassName: truenas-iscsi' '$WORK/grafswap.out' && grep -q 'ReadWriteOnce' '$WORK/grafswap.out' && grep -q 'managed-by: Helm' '$WORK/grafswap.out'"

run remodel-gallery-captures copy >"$WORK/copy.out" 2>&1
awk '/<<EOF/{f=1;next} /^EOF$/{f=0} f' "$WORK/copy.out" >"$WORK/copy.yaml"
t "copy Job is valid YAML" yq '.' "$WORK/copy.yaml"
t "copy Job runs rsync add-only with numeric ids" bash -c "yq '.spec.template.spec.containers[0].args[0]' '$WORK/copy.yaml' | grep -q -- '--numeric-ids' && ! yq '.spec.template.spec.containers[0].args[0]' '$WORK/copy.yaml' | grep -q -- '--delete'"
t "copy Job excludes lost+found" bash -c "yq '.spec.template.spec.containers[0].args[0]' '$WORK/copy.yaml' | grep -q 'exclude=/lost+found'"
t "copy Job mounts the old NFS export read-only" eq "$(yq '.spec.template.spec.volumes[0].nfs.readOnly' "$WORK/copy.yaml")" true
t "copy Job runs as root" eq "$(yq '.spec.template.spec.containers[0].securityContext.runAsUser' "$WORK/copy.yaml")" 0
t "copy Job mounts the new PVC" eq "$(yq -r '.spec.template.spec.volumes[1].persistentVolumeClaim.claimName' "$WORK/copy.yaml")" remodel-gallery-captures

run remodel-gallery-captures verify >"$WORK/verify.out" 2>&1
awk '/<<EOF/{f=1;next} /^EOF$/{f=0} f' "$WORK/verify.out" >"$WORK/verify.yaml"
t "verify Job is valid YAML" yq '.' "$WORK/verify.yaml"
t "verify Job mounts both sides read-only" eq "$(yq '[.spec.template.spec.containers[0].volumeMounts[].readOnly] | all' "$WORK/verify.yaml")" true

# A volume that backs a local PV: the copy Job uses the host path and the node.
mkdir -p "$WORK/state/home-assistant-postgres"
cat >"$WORK/state/home-assistant-postgres/data-home-assistant-postgres-0.env" <<'ENV'
OLD_PV='home-assistant-postgres-pv'
SRC_KIND='local'
SRC_NFS_SERVER=''
SRC_NFS_PATH=''
SRC_HOSTPATH='/mnt/data/home-assistant-postgres'
OLD_CLASS='local-home-assistant-postgres'
OLD_SIZE='20Gi'
OLD_MODE='ReadWriteOnce'
ENV
run home-assistant-postgres copy >"$WORK/pgcopy.out" 2>&1
awk '/<<EOF/{f=1;next} /^EOF$/{f=0} f' "$WORK/pgcopy.out" >"$WORK/pgcopy.yaml"
t "postgres copy Job is valid YAML" yq '.' "$WORK/pgcopy.yaml"
t "postgres copy Job reads the host path" eq "$(yq -r '.spec.template.spec.volumes[0].hostPath.path' "$WORK/pgcopy.yaml")" /mnt/data/home-assistant-postgres
t "postgres copy Job is pinned to the node" eq "$(yq -r '.spec.template.spec.nodeSelector."kubernetes.io/hostname"' "$WORK/pgcopy.yaml")" k8s-main
run home-assistant-postgres swap >"$WORK/pgswap.out" 2>&1
t "postgres swap orphan-deletes the StatefulSet" grep -q 'delete statefulset home-assistant-postgres --cascade=orphan' "$WORK/pgswap.out"
t "postgres swap keeps the old PV object" bash -c "! grep -E 'delete (pv|persistentvolume) ' '$WORK/pgswap.out'"

run homebox-data rollback >"$WORK/rollback.out" 2>&1
t "the dry run of a rollback goes to its end" eq "$?" 0
t "rollback gives the old PV to the PVC instead of deleting a PV" bash -c "grep -q 'patch pv .*\"path\":\"/spec/claimRef\".*\"name\":\"homebox-data\"' '$WORK/rollback.out' && ! grep -E 'delete (pv|persistentvolume) ' '$WORK/rollback.out'"

# The Home Assistant config: PV first, then the PVC, and a plain-attribute copy.
mkdir -p "$WORK/state/home-assistant-config"
cp "$WORK/state/remodel-gallery-captures/remodel-gallery-captures.env" "$WORK/state/home-assistant-config/home-assistant-config.env"
run home-assistant-config swap >"$WORK/haswap.out" 2>&1
t "swap applies the static PV before the PVC" bash -c "grep -n 'kind: PersistentVolume\$' '$WORK/haswap.out' | head -1 | cut -d: -f1 > '$WORK/a'; grep -n 'kind: PersistentVolumeClaim' '$WORK/haswap.out' | head -1 | cut -d: -f1 > '$WORK/b'; [ -s '$WORK/a' ] && [ \$(cat '$WORK/a') -lt \$(cat '$WORK/b') ]"
run home-assistant-config copy >"$WORK/hacopy.out" 2>&1
awk '/<<EOF/{f=1;next} /^EOF$/{f=0} f' "$WORK/hacopy.out" >"$WORK/hacopy.yaml"
t "the config copy skips ACLs and xattrs" eq "$(yq -r '.spec.template.spec.containers[0].env[] | select(.name == "PLAIN_ATTRS") | .value' "$WORK/hacopy.yaml")" 1
t "the other copies keep ACLs and xattrs" eq "$(yq -r '.spec.template.spec.containers[0].env[] | select(.name == "PLAIN_ATTRS") | .value' "$WORK/copy.yaml")" 0

# --- the Recreate strategy switch --------------------------------------------

STUB_STRATEGY=RollingUpdate run remodel-gallery-captures quiesce >"$WORK/q2.out" 2>&1
t "quiesce clears rollingUpdate when it switches to Recreate" bash -c "grep -q 'patch deployment/remodel-gallery.*\"strategy\":{\"type\":\"Recreate\",\"rollingUpdate\":null}' '$WORK/q2.out'"
STUB_STRATEGY=Recreate run remodel-gallery-captures quiesce >"$WORK/q3.out" 2>&1
t "quiesce leaves a Recreate Deployment alone" bash -c "grep -q 'SKIP: deployment/remodel-gallery already uses the Recreate' '$WORK/q3.out' && ! grep -q 'rollingUpdate' '$WORK/q3.out'"

# Every Deployment a unit lists for Recreate must exist in the repo.
for u in "${VOLUME_ORDER[@]}"; do
  load_volume "$u"
  for r in $V_RECREATE; do
    name="${r#*/}"
    found=""
    for f in $(git -C "$REPO_ROOT" ls-files 'deployments/*.yaml'); do
      [ -n "$(yq -r 'select(.kind == "Deployment" and .metadata.name == "'"$name"'") | .metadata.name' "$REPO_ROOT/$f" 2>/dev/null | head -n 1)" ] || continue
      found="$f"
    done
    t "$u: Deployment $name exists in the repo" test -n "$found"
  done
done

# A Kustomization that Flux marks Ready=False fails fast and prints the message.
cat >"$WORK/wait.sh" <<WAIT
. "$MIG/lib.sh"
. "$MIG/volumes.sh"
DRY_RUN=0
POLL_SECONDS=0.1
RECONCILE_TOKEN=100
. <(sed -n '/^wait_flux_ready() {/,/^}/p;/^wait_ks_ready() /p' "$MIG/migrate-volume.sh")
wait_ks_ready remodel-gallery
WAIT
STUB_KS_READY=False STUB_KS_MSG="Deployment is invalid: may not be specified when strategy type is Recreate" bash "$WORK/wait.sh" >"$WORK/w1.out" 2>&1
t "a not Ready Kustomization fails fast with the Flux message" bash -c "grep -q 'FAIL: kustomization remodel-gallery is not Ready. Flux says: Deployment is invalid' '$WORK/w1.out'"
STUB_KS_READY=False STUB_KS_HANDLED=99 KS_MAX_POLLS=3 bash "$WORK/wait.sh" >"$WORK/w3.out" 2>&1
t "a stale Ready=False from before the reconcile request is not a fast failure" bash -c "grep -q 'was not Ready after 3 polls' '$WORK/w3.out' && ! grep -q 'is not Ready. Flux says' '$WORK/w3.out'"
STUB_KS_READY=True bash "$WORK/wait.sh" >"$WORK/w2.out" 2>&1
t "a Ready Kustomization passes" grep -q 'PASS: kustomization remodel-gallery is Ready' "$WORK/w2.out"

# A HelmRelease that is Stalled (RetriesExceeded) fails fast with the Flux message.
cat >"$WORK/waithr.sh" <<WAIT
. "$MIG/lib.sh"
. "$MIG/volumes.sh"
DRY_RUN=0
POLL_SECONDS=0.1
RECONCILE_TOKEN=100
. <(sed -n '/^wait_flux_ready() {/,/^}/p' "$MIG/migrate-volume.sh")
wait_flux_ready helmrelease grafana
WAIT
STUB_KS_READY=False STUB_STALLED=True STUB_KS_MSG="Helm upgrade failed: PersistentVolumeClaim grafana spec is immutable" bash "$WORK/waithr.sh" >"$WORK/h1.out" 2>&1
t "a Stalled HelmRelease fails at once with the Flux message" bash -c "grep -q 'FAIL: helmrelease grafana is Stalled. Flux says: Helm upgrade failed' '$WORK/h1.out'"

# Cutover resets and forces the HelmRelease, like flux reconcile helmrelease --reset --force.
run grafana resume >"$WORK/hr.out" 2>&1
t "resume resets and forces the HelmRelease" bash -c "grep -q 'annotate helmrelease grafana' '$WORK/hr.out' && grep -q 'reconcile.fluxcd.io/resetAt=' '$WORK/hr.out' && grep -q 'reconcile.fluxcd.io/forceAt=' '$WORK/hr.out'"

# --- the truenas-nfs class and its canary -------------------------------------

CSI="$MIG/.."
hr="$CSI/helm-release.yaml"
nfsq() { yq -r '.spec.values.storageClasses[] | select(.name == "truenas-nfs") | '"$1" "$hr"; }
t "truenas-nfs is an NFS class that is not the default" eq "$(nfsq '.parameters.protocol + " " + (.isDefault | tostring)')" "nfs false"
t "truenas-nfs keeps volumes on delete and can expand" eq "$(nfsq '.reclaimPolicy + " " + (.allowVolumeExpansion | tostring)')" "Retain true"
t "truenas-nfs mounts hard over NFSv4.1" eq "$(nfsq '.mountOptions | join(",")')" "hard,nfsvers=4.1"
t "truenas-nfs creates a snapshot task per volume like truenas-iscsi" eq "$(nfsq '.parameters | [."snapshot.schedule", ."snapshot.retention", ."snapshot.retentionUnit", ."snapshot.recursive"] | join(" ")')" "0 2 * * * 2 WEEK false"
t "truenas-nfs is limited to one node and keeps numeric ownership" eq "$(nfsq '.parameters | ."nfs.hosts" + " " + ."nfs.rootSquash"')" "10.2.0.144 false"
t "truenas-nfs datasets live under fast/nfs, outside fast/k8s" eq "$(nfsq '.parameters.pool + "/" + .parameters.datasetPath')" "fast/nfs"
"$CSI/nfs-canary.sh" --dry-run >"$WORK/canary.yaml" 2>&1
t "the canary PVC is ReadWriteMany on truenas-nfs" eq "$(yq -r 'select(.kind == "PersistentVolumeClaim") | .spec.accessModes[0] + " " + .spec.storageClassName' "$WORK/canary.yaml")" "ReadWriteMany truenas-nfs"
t "the canary has a non-root writer with fsGroup and a root reader on one PVC" eq "$(yq -r 'select(.kind == "Pod") | .metadata.name + ":" + .spec.volumes[0].persistentVolumeClaim.claimName' "$WORK/canary.yaml" | tr '\n' ' ')" "writer:shared reader:shared "

# --- the portal cutover ---------------------------------------------------------

# A kubectl stub for portal-cutover.sh: serves the driver name, the attachments
# (STUB_VA, one "name|pv|node|attacher|portal|attached" per line) and a few reads, and logs every call.
cat >"$WORK/portal-kubectl" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
args="$*"
case "$args" in
  *"get sc"*provisioner*) echo csi.truenas.io ;;
  *"get kustomization"*"spec.suspend"*) echo "${STUB_SUSPEND:-true}" ;;
  *"get volumeattachment"*)
    [ "${STUB_FAIL_VA:-}" = 1 ] && exit 1
    # STUB_VA_READS: how many reads still show the attachment; a later read shows none, as after a detach.
    n=$(( $(cat "$STUB_VA_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$STUB_VA_COUNT"
    [ "$n" -le "${STUB_VA_READS:-999999}" ] && printf '%s' "${STUB_VA:-}" ;;
  *"get pods"*"--field-selector"*)
    [ "${STUB_FAIL_PODS:-}" = 1 ] && exit 1
    printf '%s' "${STUB_PODS:-}" ;;
  *"get pvc"*volumeName*) echo "pv-${args##*get pvc }" | awk '{print $1}' ;;
  *"get helmrelease"*iscsiPortal*) echo "${STUB_HR_PORTAL:-192.168.20.1:3260}" ;;
  *".spec.replicas"*) echo "${STUB_REPLICAS:-1}" ;;
  *"get deploy -o"*) echo truenas-csi-controller ;;
  *"get nodes"*) echo "k8s-main True" ;;
  *"get pods"*"-n truenas-csi"* | *"-n truenas-csi get pods"*) echo "truenas-csi-controller-x true" ;;
esac
exit 0
STUB
chmod +x "$WORK/portal-kubectl"
export STUB_LOG="$WORK/portal.log" STUB_VA_COUNT="$WORK/va-count"
pc() { KUBECTL="$WORK/portal-kubectl" MIGRATE_STATE_DIR="$WORK/pstate" "$MIG/portal-cutover.sh" "$@"; }
NEW='192.168.20.1:3260'
OLD='10.5.90.74:3260'
va() { printf 'va-%s|pv-%s|k8s-main|csi.truenas.io|%s|true\n' "$1" "$1" "$2"; }

: >"$STUB_LOG"
STORAGE_LINKS_CABLED="" pc preflight >"$WORK/pc1.out" 2>&1
t "every phase but status refuses to run until the cabling is confirmed" bash -c "grep -q '^PAUSED:' '$WORK/pc1.out' && grep -q 'STORAGE_LINKS_CABLED=confirmed' '$WORK/pc1.out'"
t "and it exits 2 without a single kubectl call" bash -c "STORAGE_LINKS_CABLED='' KUBECTL='$WORK/portal-kubectl' '$MIG/portal-cutover.sh' recycle all --dry-run >/dev/null 2>&1; [ \$? = 2 ] && [ ! -s '$STUB_LOG' ]"
for phase in restart-controller canary verify; do
  t "$phase refuses without the cabling" bash -c "STORAGE_LINKS_CABLED='' KUBECTL='$WORK/portal-kubectl' '$MIG/portal-cutover.sh' $phase --dry-run >/dev/null 2>&1; [ \$? = 2 ]"
done
STORAGE_LINKS_CABLED="" STUB_VA="$(
  va a "$OLD"
  va b "$NEW"
)" pc status >"$WORK/pc2.out" 2>&1
t "status is read-only and needs no cable" bash -c "grep -q '2 attachment(s) of csi.truenas.io: 1 on the storage portal, 1 on the old one' '$WORK/pc2.out'"

STORAGE_LINKS_CABLED=confirmed pc recycle all --yes >"$WORK/pc3.out" 2>&1
t "recycle refuses without a passing canary" bash -c "grep -q 'no passing canary on record' '$WORK/pc3.out'"
mkdir -p "$WORK/pstate/portal-cutover" && echo ok >"$WORK/pstate/portal-cutover/canary.ok"
STORAGE_LINKS_CABLED=confirmed pc recycle >"$WORK/pc3b.out" 2>&1
t "recycle needs a unit or all" bash -c "grep -q 'name a unit or all' '$WORK/pc3b.out'"
rm -f "$WORK/pstate/portal-cutover/canary.ok"

: >"$STUB_LOG"
STORAGE_LINKS_CABLED=confirmed STUB_VA="$(va x "$OLD")" pc recycle remodel-gallery-captures --dry-run --yes >"$WORK/pc4.out" 2>&1
t "recycle suspends Flux, scales to 0 and back, and resumes" bash -c "
  grep -q 'patch kustomization remodel-gallery.*\"suspend\":true' '$WORK/pc4.out' &&
  grep -q 'scale deployment/remodel-gallery --replicas=0' '$WORK/pc4.out' &&
  grep -q 'patch kustomization remodel-gallery.*\"suspend\":false' '$WORK/pc4.out'"
t "recycle never deletes a PVC, a PV or a namespace" bash -c "! grep -E 'delete (pvc|pv|persistentvolume|namespace|ns) ' '$WORK/pc4.out'"
mkdir -p "$WORK/pstate/portal-cutover/remodel-gallery-captures"
echo "deployment/remodel-gallery 7" >"$WORK/pstate/portal-cutover/remodel-gallery-captures/replicas.txt"
echo ok >"$WORK/pstate/portal-cutover/canary.ok"
STORAGE_LINKS_CABLED=confirmed STUB_VA="$(va x "$OLD")" timeout 15 env KUBECTL="$WORK/portal-kubectl" MIGRATE_STATE_DIR="$WORK/pstate" "$MIG/portal-cutover.sh" recycle remodel-gallery-captures --yes >/dev/null 2>&1 </dev/null || true
t "a stale replicas file from an earlier recycle does not pin the old count" eq "$(cat "$WORK/pstate/portal-cutover/remodel-gallery-captures/replicas.txt")" "deployment/remodel-gallery 1"
RF="$WORK/pstate/portal-cutover/remodel-gallery-captures/replicas.txt"
echo "deployment/remodel-gallery 7" >"$RF"
STORAGE_LINKS_CABLED=confirmed STUB_REPLICAS=0 STUB_VA="$(va x "$OLD")" timeout 15 env KUBECTL="$WORK/portal-kubectl" MIGRATE_STATE_DIR="$WORK/pstate" "$MIG/portal-cutover.sh" recycle remodel-gallery-captures --yes >/dev/null 2>&1 </dev/null || true
t "a rerun on a workload already at 0 keeps the saved replica count" eq "$(cat "$RF")" "deployment/remodel-gallery 7"
rm -f "$WORK/pstate/portal-cutover/canary.ok"
# A fresh log, so that only this dry run is checked; the namespaced writes start with -n NS, so match the verb after the flags.
: >"$STUB_LOG"
STORAGE_LINKS_CABLED=confirmed STUB_VA="$(va x "$OLD")" pc recycle remodel-gallery-captures --dry-run --yes >"$WORK/pc-dry.out" 2>&1
t "recycle changes nothing in a dry run" bash -c "grep -q '^PASS: recycled ' '$WORK/pc-dry.out' && ! grep -E '(^| )(scale|patch|delete|annotate) ' '$STUB_LOG'"

STORAGE_LINKS_CABLED=confirmed pc recycle home-assistant-config --dry-run --yes >"$WORK/pc5.out" 2>&1
t "the NFS config volume is not recycled" bash -c "grep -q 'is not an iSCSI unit' '$WORK/pc5.out' || grep -q 'unknown unit' '$WORK/pc5.out'"
STORAGE_LINKS_CABLED=confirmed pc recycle nope --dry-run --yes >"$WORK/pc5b.out" 2>&1
t "an unknown unit is refused" bash -c "grep -q 'unknown unit' '$WORK/pc5b.out'"

STORAGE_LINKS_CABLED=confirmed pc recycle home-assistant-postgres --dry-run --yes >"$WORK/pc6.out" 2>&1
t "the database is stopped after Home Assistant and started before it" bash -c "
  ha=\$(grep -n 'scale deployment/home-assistant --replicas=0' '$WORK/pc6.out' | head -1 | cut -d: -f1)
  db=\$(grep -n 'scale statefulset/home-assistant-postgres --replicas=0' '$WORK/pc6.out' | head -1 | cut -d: -f1)
  [ -n \"\$ha\" ] && [ -n \"\$db\" ] && [ \"\$ha\" -lt \"\$db\" ]"
t "a paused operator unit is paused and un-paused" bash -c "
  STORAGE_LINKS_CABLED=confirmed KUBECTL='$WORK/portal-kubectl' MIGRATE_STATE_DIR='$WORK/pstate' '$MIG/portal-cutover.sh' recycle victoria-metrics-data --dry-run --yes 2>&1 |
  grep -c 'paused\":' | grep -qx 2"

STORAGE_LINKS_CABLED=confirmed STUB_VA="$(va remodel-gallery-captures "$NEW")" pc recycle remodel-gallery-captures --dry-run --yes >"$WORK/pc7.out" 2>&1
t "a unit already on the storage portal is skipped" bash -c "grep -q 'SKIP: unit remodel-gallery-captures is already attached through' '$WORK/pc7.out' && ! grep -q 'scale deployment' '$WORK/pc7.out'"

STORAGE_LINKS_CABLED=confirmed STUB_VA="$(
  va a "$NEW"
  va b "$NEW"
)" pc verify >"$WORK/pc8.out" 2>&1
t "verify passes when every attachment uses the storage portal" bash -c "grep -q '^PASS: every iSCSI attachment uses $NEW' '$WORK/pc8.out'"
t "verify fails and names the volume still on the old portal" bash -c "STORAGE_LINKS_CABLED=confirmed STUB_VA=\"\$(printf 'va-a|pv-a|k8s-main|csi.truenas.io|$NEW|true\\nva-b|pv-b|k8s-main|csi.truenas.io|$OLD|true\\n')\" KUBECTL='$WORK/portal-kubectl' MIGRATE_STATE_DIR='$WORK/pstate' '$MIG/portal-cutover.sh' verify >'$WORK/pc9.out' 2>&1; [ \$? = 1 ] && grep -q 'FAIL: pv-b is attached through $OLD' '$WORK/pc9.out'"
t "verify ignores attachments of other drivers" bash -c "STORAGE_LINKS_CABLED=confirmed STUB_VA='va-n|pv-n|k8s-main|other.csi|$OLD|true' KUBECTL='$WORK/portal-kubectl' MIGRATE_STATE_DIR='$WORK/pstate' '$MIG/portal-cutover.sh' verify 2>&1 | grep -q 'SKIP: no attachments'"

STORAGE_LINKS_CABLED=confirmed STUB_HR_PORTAL="$OLD" pc restart-controller --dry-run --yes >"$WORK/pc10.out" 2>&1
t "restart-controller refuses while the HelmRelease still has the old portal" bash -c "grep -q 'not $NEW' '$WORK/pc10.out' && ! grep -q 'rollout restart' '$WORK/pc10.out'"
STORAGE_LINKS_CABLED=confirmed pc restart-controller --dry-run --yes >"$WORK/pc11.out" 2>&1
t "restart-controller restarts the controller Deployment" grep -q 'rollout restart deployment/truenas-csi-controller' "$WORK/pc11.out"

STORAGE_LINKS_CABLED=confirmed pc canary --dry-run >"$WORK/pc12.out" 2>&1
awk '/<<EOF/{f=1;next} /^EOF$/{f=0} f' "$WORK/pc12.out" >"$WORK/pc12.yaml"
t "the canary is a scratch PVC on truenas-iscsi and a pod on the node" eq "$(yq -r 'select(.kind == "PersistentVolumeClaim") | .spec.storageClassName' "$WORK/pc12.yaml")|$(yq -r 'select(.kind == "Pod") | .spec.nodeName' "$WORK/pc12.yaml")" "truenas-iscsi|k8s-main"
t "the canary runs as a non-root user with an fsGroup" eq "$(yq -r 'select(.kind == "Pod") | .spec.securityContext.runAsUser | tostring' "$WORK/pc12.yaml")" 1000

# `verify` checks every attachment of the driver, so `recycle all` has to reach every truenas-iscsi volume that git
# makes: each PVC of a manifest, and by its file each one that a Helm chart or a StatefulSet makes.
{
  for f in $(git -C "$REPO_ROOT" grep -l 'storageClassName: truenas-iscsi' -- 'deployments/*.yaml'); do
    pvcs="$(yq -r 'select(.kind == "PersistentVolumeClaim" and .spec.storageClassName == "truenas-iscsi") | .metadata.name' "$REPO_ROOT/$f")"
    echo "${pvcs:-$f}"
  done
  for u in "${RETIRED_FROM_GIT[@]}"; do load_volume "$u"; echo "$V_PVCS"; done
} | sort >"$WORK/in-git"
STORAGE_LINKS_CABLED=confirmed pc recycle all --dry-run --yes >"$WORK/pc13.out" 2>&1
sed -n 's/^INFO: unit \([^ ]*\)$/\1/p' "$WORK/pc13.out" | while read -r u; do
  load_volume "$u"
  if [ -n "$V_MANIFEST" ]; then tr ' ' '\n' <<<"$V_PVCS"; else echo "$V_GITCHECK"; fi
done | sort >"$WORK/recycled"
t "recycle all goes to its end" grep -q '^PASS: recycled ' "$WORK/pc13.out"
t "recycle all reaches every truenas-iscsi volume in git or retired from it, each one once" diff "$WORK/in-git" "$WORK/recycled"

# A claim that no pod mounts and that is detached has nothing to move, so recycle skips it and goes on. A claim that a
# pod mounts, or that is still attached, is recycled as before.
STORAGE_LINKS_CABLED=confirmed pc recycle home-assistant-app-daemon-config --dry-run --yes >"$WORK/pc14.out" 2>&1
t "recycle skips a claim that no pod mounts and that is detached, and says so" bash -c "grep -q '^SKIP: unit home-assistant-app-daemon-config' '$WORK/pc14.out' && ! grep -q 'is on ' '$WORK/pc14.out' && grep -q '^PASS: recycled home-assistant-app-daemon-config' '$WORK/pc14.out'"
STUB_PODS="home-assistant-app-daemon-x|home-assistant-app-daemon-config," STORAGE_LINKS_CABLED=confirmed pc recycle home-assistant-app-daemon-config --dry-run --yes >"$WORK/pc15.out" 2>&1
t "recycle does not skip a claim that a pod mounts as detached and unused" bash -c "! grep -q 'has no pod and its volumes are detached' '$WORK/pc15.out' && grep -q '^PASS: recycled ' '$WORK/pc15.out'"
STORAGE_LINKS_CABLED=confirmed STUB_VA="$(va home-assistant-app-daemon-config "$OLD")" pc recycle home-assistant-app-daemon-config --dry-run --yes >"$WORK/pc16.out" 2>&1
t "recycle does not skip a claim that is still attached as detached and unused, before it detaches it" bash -c "! grep -q 'has no pod and its volumes are detached' '$WORK/pc16.out' && grep -q '^PASS: recycled ' '$WORK/pc16.out'"

# A failed read is not an empty answer: a claim whose pod or attachment list cannot be read is not skipped, and the unit
# is not changed.
t "a failed pod read stops the unit instead of skipping its claim" bash -c "STORAGE_LINKS_CABLED=confirmed STUB_FAIL_PODS=1 KUBECTL='$WORK/portal-kubectl' MIGRATE_STATE_DIR='$WORK/pstate' '$MIG/portal-cutover.sh' recycle home-assistant-app-daemon-config --dry-run --yes >'$WORK/pc17.out' 2>&1; [ \$? = 1 ] && grep -q 'could not read the state of home-assistant-app-daemon-config' '$WORK/pc17.out' && ! grep -q '^SKIP: unit' '$WORK/pc17.out'"
t "a failed attachment read stops the unit instead of skipping its claim" bash -c "STORAGE_LINKS_CABLED=confirmed STUB_FAIL_VA=1 KUBECTL='$WORK/portal-kubectl' MIGRATE_STATE_DIR='$WORK/pstate' '$MIG/portal-cutover.sh' recycle home-assistant-app-daemon-config --dry-run --yes >'$WORK/pc18.out' 2>&1; [ \$? = 1 ] && grep -q 'could not read the state of home-assistant-app-daemon-config' '$WORK/pc18.out' && ! grep -q '^SKIP: unit' '$WORK/pc18.out'"

# A workloadless claim with a stale attachment (one that shows for the first read and then is gone, as after the detach) is
# detached and finishes at once. It does not wait five minutes for a reattach that no workload will make, which would time
# out here.
STALE="$(va home-assistant-app-daemon-config "$OLD")"
t "a workloadless claim with a stale attachment finishes after the detach, without waiting to reattach" bash -c "rm -f '$WORK/va-count'; mkdir -p '$WORK/pstale/portal-cutover'; echo ok >'$WORK/pstale/portal-cutover/canary.ok'; STORAGE_LINKS_CABLED=confirmed STUB_VA='$STALE' STUB_VA_READS=1 KUBECTL='$WORK/portal-kubectl' MIGRATE_STATE_DIR='$WORK/pstale' timeout 60 '$MIG/portal-cutover.sh' recycle home-assistant-app-daemon-config --yes >'$WORK/pc19.out' 2>&1 </dev/null; [ \$? = 0 ] && grep -q '^SKIP: unit home-assistant-app-daemon-config has no workload' '$WORK/pc19.out'"

# A volume that was made on iSCSI has nothing to move from. A phase that starts anyway stops the app, so this is
# not a dry run: the stub logs what the script would do to the cluster.
for u in "${MADE_ON_ISCSI[@]}"; do
  for cmd in "migrate-volume.sh $u" "migrate-volume.sh $u quiesce" "migrate-volume.sh $u rollback" "preflight.sh $u"; do
    : >"$STUB_LOG"
    # shellcheck disable=SC2086
    ASSUME_YES=1 KUBECTL="$WORK/portal-kubectl" MIGRATE_STATE_DIR="$WORK/mstate" timeout 15 "$MIG"/$cmd >"$WORK/made.out" 2>&1
    t "$cmd: refused, and it changes nothing" eq "$?|$(grep -c 'FAIL: unknown unit' "$WORK/made.out")|$(grep -cE '(^| )(scale|patch|delete|annotate|apply|create) ' "$STUB_LOG")" "1|1|0"
  done
done
if command -v shellcheck >/dev/null 2>&1; then
  t "portal-cutover.sh passes shellcheck" shellcheck -x -P "$MIG" "$MIG/portal-cutover.sh"
fi

# --- the portal in the HelmRelease -----------------------------------------------

t "the driver uses the storage network portal" eq "$(yq -r '.spec.values.truenas.iscsiPortal' "$hr")" "$NEW"
t "the API URL stays on the management address" eq "$(yq -r '.spec.values.truenas.url' "$hr")" wss://10.5.90.74

t "every script passes bash -n" bash -c "for f in '$MIG'/*.sh '$TESTS'/*.sh '$MIG'/../nfs-canary.sh; do bash -n \"\$f\" || exit 1; done"
t "unknown unit is refused" bash -c "! '$MIG/migrate-volume.sh' nope preflight"

echo
if [ "$bad" = 0 ]; then echo "PASS: migration tests"; else
  echo "FAIL: migration tests"
  exit 1
fi
