#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2015,SC2155
# Move one volume (one unit of volumes.sh) from the NFS class to truenas-iscsi.
#
#   migrate-volume.sh <unit> [phase] [--dry-run] [--yes] [--copy-back]
#
# Run it from the checkout of the PR branch of the unit. Phases, in order:
#
#   preflight   read-only checks (preflight.sh)
#   quiesce     suspend Flux, scale the workload to 0, wait until no pod uses the PVC
#   protect     set the old PV to Retain and record where its data lives
#   swap        delete the old PVC (the PV and its data stay), create the new one
#   copy        one-shot rsync Job: old data into the new volume, add-only
#   verify      read-only Job: counts, bytes, owners, checksums. PASS or FAIL
#
# Without a phase it runs preflight to verify, and stops with the workload down.
# Then merge the PR and run the two phases that finish the move:
#
#   cutover       checks the PR is on main, resumes Flux, scales the workload up
#   backup-check  Velero-scope units: take a backup and check the DataUpload
#
# Undo, at any time before you remove the old volume by hand:
#
#   rollback [--copy-back]   re-bind the old PV to a recreated old PVC
#   resume                   after reverting the PR: resume Flux, scale up
#   status                   what the cluster and the state files say
#
# Every phase reads the cluster to see what is already done, so a failed or
# interrupted run can simply be started again. Nothing here deletes an old PV,
# a Synology directory or a zvol. --dry-run prints each change and makes none.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=volumes.sh
. "$HERE/volumes.sh"

COPY_TIMEOUT="${COPY_TIMEOUT:-21600}"
VERIFY_TIMEOUT="${VERIFY_TIMEOUT:-7200}"
NODE="${NODE:-k8s-main}"
JOB_IMAGE="${JOB_IMAGE:-alpine:3.22}"
COPY_BACK=0
unit="" phase=""
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    --yes) ASSUME_YES=1 ;;
    --copy-back) COPY_BACK=1 ;;
    -h | --help)
      sed -n '2,37p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    -*) die "unknown flag: $a" ;;
    *) if [ -z "$unit" ]; then unit="$a"; else phase="$a"; fi ;;
  esac
done
[ -n "$unit" ] || die "usage: migrate-volume.sh <unit> [phase]  (units: ${VOLUME_ORDER[*]})"
in_list "$unit" "${VOLUME_ORDER[*]}" && load_volume "$unit" || die "unknown unit: $unit (units: ${VOLUME_ORDER[*]})"
need_cmd "$KUBECTL"
UDIR="$STATE_DIR/$unit"
[ "$DRY_RUN" = 1 ] || mkdir -p "$UDIR"

# --- small helpers ---------------------------------------------------------

stop_if_failed() {
  if [ "$FAILED" != 0 ]; then
    echo "FAIL: stopped in phase $1. Fix the cause and run the same command again." >&2
    exit 1
  fi
}

reconcile_source() {
  local token
  token="$(date -u +%s)"
  kw -n "$NS" annotate gitrepository default --overwrite "reconcile.fluxcd.io/requestedAt=$token" >/dev/null
  [ "$DRY_RUN" = 1 ] && return 0
  local waited=0
  until [ "$(k -n "$NS" get gitrepository default -o 'jsonpath={.status.lastHandledReconcileAt}' 2>/dev/null)" = "$token" ]; do
    if [ "$waited" -gt 300 ]; then
      fail "GitRepository default did not reconcile"
      return 1
    fi
    sleep 3
    waited=$((waited + 3))
  done
  pass "GitRepository default fetched the latest commit"
}

# Replica counts are saved once, before the first scale-down, so a re-run never
# saves a 0 that this script itself caused.
replicas_file="$UDIR/replicas.txt"
save_replicas() {
  local r n
  for r in $V_STOP_FIRST $V_SCALE; do
    grep -q "^$r " "$replicas_file" 2>/dev/null && continue
    n="$(k -n "$NS" get "$r" -o 'jsonpath={.spec.replicas}' 2>/dev/null)"
    [ -n "$n" ] || n=1
    [ "$DRY_RUN" = 1 ] || echo "$r $n" >>"$replicas_file"
    note "saved replicas of $r: $n"
  done
}
saved_replicas() { awk -v r="$1" '$1 == r { print $2 }' "$replicas_file" 2>/dev/null; }

scale_to() { # workload replicas
  kw -n "$NS" scale "$1" --replicas="$2" >/dev/null
}

# A phase that is run again finds the Jobs of this script on the new PVC. They are not the app.
no_app_pods_using() { ! pods_using "$1" | grep -v '^migrate-' >/dev/null; }

class_of() { pvc_field "$1" '{.spec.storageClassName}'; }

# migrated PVC: is it on the new volume already? A static PV unit is migrated when
# the claim is bound to that PV, the others when they are on truenas-iscsi.
migrated() {
  if [ -n "$V_STATIC_PV" ]; then
    [ "$(pvc_field "$1" '{.spec.volumeName}')" = "$V_STATIC_PV" ]
  else
    [ "$(class_of "$1")" = truenas-iscsi ]
  fi
}

load_state() { # pvc -> sources the state file
  local f
  f="$(state_file "$unit" "$1")"
  [ -f "$f" ] || return 1
  # shellcheck disable=SC1090
  . "$f"
}

# --- manifests --------------------------------------------------------------

new_pvc_manifest() { # pvc
  local pvc="$1"
  case "$V_GENERATED" in
    "") pvc_doc "$REPO_ROOT/$V_MANIFEST" "$pvc" ;;
    grafana)
      # Helm owns this PVC. These labels and annotations let the next helm
      # upgrade adopt it, and the values it patches in equal what is here, so
      # the immutable fields do not change.
      cat <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: grafana
  namespace: $NS
  labels:
    app.kubernetes.io/name: grafana
    app.kubernetes.io/instance: grafana
    app.kubernetes.io/managed-by: Helm
  annotations:
    meta.helm.sh/release-name: grafana
    meta.helm.sh/release-namespace: $NS
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: truenas-iscsi
  resources:
    requests:
      storage: $V_TARGET_SIZE
YAML
      ;;
    postgres)
      cat <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: $pvc
  namespace: $NS
  labels:
    app: home-assistant-postgres
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: truenas-iscsi
  resources:
    requests:
      storage: $V_TARGET_SIZE
YAML
      ;;
  esac
}

# job_yaml NAME PVC DIRECTION SCRIPT_FILE ENV...
# DIRECTION: forward (old -> new), back (new -> old), check (both read-only).
job_yaml() {
  local name="$1" pvc="$2" dir="$3" script="$4"
  shift 4
  local dst_ro="false" src_vol="" old_vol node_sel=""
  load_state "$pvc" || { [ "$DRY_RUN" = 1 ] && { SRC_KIND=nfs SRC_NFS_SERVER=SERVER SRC_NFS_PATH=PATH SRC_HOSTPATH=""; } || die "no state for $pvc (run the protect phase)"; }
  [ "$dir" = check ] && dst_ro="true"
  old_vol="$SRC_KIND"
  if [ "$old_vol" = nfs ]; then
    # Old side is the NFS export. Read-only unless the copy goes back.
    src_vol="nfs: {server: $SRC_NFS_SERVER, path: $SRC_NFS_PATH, readOnly: $([ "$dir" = back ] && echo false || echo true)}"
  else
    src_vol="hostPath: {path: $SRC_HOSTPATH, type: Directory}"
    node_sel="nodeSelector: {kubernetes.io/hostname: $NODE}"
  fi
  local old_mount new_mount old_ro new_ro old_desc new_desc
  if [ "$dir" = back ]; then
    # /src is the new volume, /dst the old export.
    old_mount="/dst" new_mount="/src" old_ro="false" new_ro="true"
    old_desc="old $SRC_KIND volume" new_desc="new iSCSI volume $pvc"
  else
    old_mount="/src" new_mount="/dst" old_ro="true" new_ro="$dst_ro"
    old_desc="old $SRC_KIND volume" new_desc="new iSCSI volume $pvc"
  fi
  local src_desc dst_desc
  if [ "$dir" = back ]; then src_desc="$new_desc" dst_desc="$old_desc"; else src_desc="$old_desc" dst_desc="$new_desc"; fi
  cat <<YAML
apiVersion: batch/v1
kind: Job
metadata:
  name: $name
  namespace: $NS
  labels: {app.kubernetes.io/name: volume-migration}
spec:
  backoffLimit: 0
  template:
    metadata:
      labels: {app.kubernetes.io/name: volume-migration}
    spec:
      restartPolicy: Never
      ${node_sel}
      containers:
        - name: job
          image: $JOB_IMAGE
          securityContext: {runAsUser: 0}
          env:
            - {name: SRC_DESC, value: "$src_desc"}
            - {name: DST_DESC, value: "$dst_desc"}
YAML
  local kv
  for kv in "$@"; do
    printf '            - {name: %s, value: "%s"}\n' "${kv%%=*}" "${kv#*=}"
  done
  cat <<YAML
          command: ["sh", "-c"]
          args:
            - |
YAML
  sed 's/^/              /' "$HERE/jobs/$script"
  cat <<YAML
          volumeMounts:
            - {name: old, mountPath: $old_mount, readOnly: $old_ro}
            - {name: new, mountPath: $new_mount, readOnly: $new_ro}
      volumes:
        - name: old
          $src_vol
        - name: new
          persistentVolumeClaim: {claimName: $pvc, readOnly: $new_ro}
YAML
}

# run_job NAME PVC DIRECTION SCRIPT TIMEOUT ENV...  -> 0 when the Job succeeded
run_job() {
  local name="$1" pvc="$2" dir="$3" script="$4" timeout="$5"
  shift 5
  local ok failed waited=0
  ok="$(k -n "$NS" get job "$name" -o 'jsonpath={.status.succeeded}' 2>/dev/null)"
  if [ "$ok" = 1 ] && [ "${REDO:-0}" != 1 ]; then
    skip "Job $name already succeeded (delete it to run again)"
    return 0
  fi
  kw -n "$NS" delete job "$name" --ignore-not-found --wait=true >/dev/null
  job_yaml "$name" "$pvc" "$dir" "$script" "$@" | kw_stdin -n "$NS" apply -f - >/dev/null
  [ "$DRY_RUN" = 1 ] && return 0
  note "Job $name started (timeout ${timeout}s). Follow it: kubectl -n $NS logs -f job/$name"
  while :; do
    ok="$(k -n "$NS" get job "$name" -o 'jsonpath={.status.succeeded}' 2>/dev/null)"
    failed="$(k -n "$NS" get job "$name" -o 'jsonpath={.status.failed}' 2>/dev/null)"
    [ "$ok" = 1 ] && break
    if [ -n "$failed" ] && [ "$failed" -ge 1 ]; then
      k -n "$NS" logs "job/$name" --tail=40 >&2 || true
      fail "Job $name failed (see the log above; the old volume is untouched)"
      return 1
    fi
    if [ "$waited" -ge "$timeout" ]; then
      fail "Job $name did not finish in ${timeout}s (it keeps running; re-run this phase to wait again)"
      return 1
    fi
    sleep 10
    waited=$((waited + 10))
  done
  k -n "$NS" logs "job/$name" >"$UDIR/$name.log" 2>&1 || true
  k -n "$NS" logs "job/$name" --tail=25
  return 0
}

# --- phases -----------------------------------------------------------------

phase_preflight() {
  "$HERE/preflight.sh" "$unit" || FAILED=1
  stop_if_failed preflight
}

pg_counts() { # prints "states events statistics"
  # shellcheck disable=SC2016
  local sh='for t in states events statistics; do psql -U "$POSTGRES_USER" -d homeassistant -Atc "select count(*) from $t"; done'
  k -n "$NS" exec home-assistant-postgres-0 -- sh -c "$sh" 2>/dev/null | tr '\n' ' '
}

# A Deployment that the PR moves from RollingUpdate to Recreate cannot be applied
# by Flux while the live object still carries the defaulted rollingUpdate block:
# the API server rejects "rollingUpdate may not be specified when strategy type
# is Recreate" and the Kustomization stays not Ready with the workload at 0.
# So switch the live Deployment first. Only when it is not Recreate already.
fix_strategies() {
  local r cur
  for r in $V_RECREATE; do
    cur="$(k -n "$NS" get "$r" -o 'jsonpath={.spec.strategy.type}' 2>/dev/null)"
    if [ "$cur" = Recreate ]; then
      skip "$r already uses the Recreate strategy"
      continue
    fi
    kw -n "$NS" patch "$r" --type merge -p '{"spec":{"strategy":{"type":"Recreate","rollingUpdate":null}}}' >/dev/null &&
      pass "$r switched to the Recreate strategy (rollingUpdate cleared)" || fail "could not patch the strategy of $r"
  done
}

# wait_flux_ready KIND NAME: waits for Ready=True on a Kustomization or a
# HelmRelease. When Flux reports Ready=False twice in a row for the current
# request, or Stalled=True, it prints the Flux message and fails at once,
# instead of waiting out the timeout in silence. A Ready=False that predates
# the reconcile request (the previous failure) is not counted.
wait_flux_ready() {
  local kind="$1" name="$2" polls=0 bad=0 status msg handled stalled
  [ "$DRY_RUN" = 1 ] && return 0
  while :; do
    status="$(k -n "$NS" get "$kind" "$name" -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)"
    msg="$(k -n "$NS" get "$kind" "$name" -o 'jsonpath={.status.conditions[?(@.type=="Ready")].message}' 2>/dev/null)"
    if [ "$status" = True ]; then
      pass "$kind $name is Ready"
      return 0
    fi
    stalled="$(k -n "$NS" get "$kind" "$name" -o 'jsonpath={.status.conditions[?(@.type=="Stalled")].status}' 2>/dev/null)"
    handled="$(k -n "$NS" get "$kind" "$name" -o 'jsonpath={.status.lastHandledReconcileAt}' 2>/dev/null)"
    if [ "$stalled" = True ] && [ "$handled" = "$RECONCILE_TOKEN" ]; then
      fail "$kind $name is Stalled. Flux says: $msg"
      return 1
    fi
    if [ "$status" = False ] && [ "$handled" = "$RECONCILE_TOKEN" ]; then bad=$((bad + 1)); else bad=0; fi
    if [ "$bad" -ge 2 ]; then
      fail "$kind $name is not Ready. Flux says: $msg"
      return 1
    fi
    if [ "$polls" -ge "${KS_MAX_POLLS:-90}" ]; then
      fail "$kind $name was not Ready after ${KS_MAX_POLLS:-90} polls of ${POLL_SECONDS:-10}s. Last Flux message: $msg"
      return 1
    fi
    sleep "${POLL_SECONDS:-10}"
    polls=$((polls + 1))
  done
}
wait_ks_ready() { wait_flux_ready kustomization "$1"; }

# A HelmRelease that Flux upgraded between the merge and the swap fails on the
# immutable PVC fields and ends Stalled (RetriesExceeded). Resuming it does not
# retry. This is `flux reconcile helmrelease NAME --reset --force`: the three
# annotations the helm-controller reads to reset the retry counter and retry.
reset_helmrelease() {
  kw -n "$NS" annotate helmrelease "$1" --overwrite \
    "reconcile.fluxcd.io/requestedAt=$RECONCILE_TOKEN" \
    "reconcile.fluxcd.io/resetAt=$RECONCILE_TOKEN" \
    "reconcile.fluxcd.io/forceAt=$RECONCILE_TOKEN" >/dev/null
}

phase_quiesce() {
  confirm "Stop $V_SCALE for unit $unit (downtime starts)?"
  save_replicas
  suspend_flux
  if [ -n "$V_HELMRELEASE" ]; then
    patch_suspend helmrelease "$V_HELMRELEASE" true
    pass "HelmRelease $V_HELMRELEASE suspended"
  fi
  if [ -n "$V_PAUSE" ]; then
    kw -n "$NS" patch "$V_PAUSE" --type merge -p '{"spec":{"paused":true}}' >/dev/null
    pass "$V_PAUSE paused (the operator will not undo the scale-down)"
  fi
  fix_strategies
  local r
  for r in $V_STOP_FIRST; do
    scale_to "$r" 0
    pass "$r scaled to 0"
  done
  if [ "$V_GENERATED" = postgres ]; then
    wait_until 300 "Home Assistant pods are gone" bash -c "[ -z \"\$($KUBECTL -n $NS get pods -l app=home-assistant -o name 2>/dev/null)\" ]"
    counts="$(pg_counts)"
    [ -n "$counts" ] && {
      [ "$DRY_RUN" = 1 ] || echo "$counts" >"$UDIR/pg-counts.txt"
      note "row counts before (states events statistics): $counts"
    }
    if [ "$(k -n "$NS" get job ha-pg-premigrate -o 'jsonpath={.status.succeeded}' 2>/dev/null)" = 1 ]; then
      skip "on-demand dump ha-pg-premigrate already done"
    else
      kw -n "$NS" delete job ha-pg-premigrate --ignore-not-found --wait=true >/dev/null
      kw -n "$NS" create job ha-pg-premigrate --from=cronjob/home-assistant-postgres-backup >/dev/null
      [ "$DRY_RUN" = 1 ] || kw -n "$NS" wait job/ha-pg-premigrate --for=condition=complete --timeout=1800s >/dev/null &&
        pass "on-demand pg_dump finished (check the file on the NFS share, run restore-check.sh on it)" ||
        fail "on-demand pg_dump did not complete"
    fi
  fi
  for r in $V_SCALE; do
    scale_to "$r" 0
    pass "$r scaled to 0"
  done
  local pvc
  for pvc in $V_PVCS; do
    wait_until 600 "no pod of the app mounts $pvc" no_app_pods_using "$pvc"
  done
  pause_held || fail "Flux was in the middle of a round and undid the pause: run this phase again"
  stop_if_failed quiesce
}

phase_protect() {
  local pvc pv kind
  for pvc in $V_PVCS; do
    if migrated "$pvc"; then
      skip "PVC $pvc is already on iSCSI; no old PV to protect"
      continue
    fi
    pv="$(pvc_field "$pvc" '{.spec.volumeName}')"
    [ -n "$pv" ] || {
      fail "PVC $pvc has no bound PV"
      continue
    }
    if [ ! -f "$(state_file "$unit" "$pvc")" ]; then
      kind=nfs
      [ -n "$(pv_field "$pv" '{.spec.local.path}')" ] && kind=local
      if [ "$DRY_RUN" != 1 ]; then
        {
          echo "OLD_PV='$pv'"
          echo "SRC_KIND='$kind'"
          echo "SRC_NFS_SERVER='$(pv_field "$pv" '{.spec.nfs.server}')'"
          echo "SRC_NFS_PATH='$(pv_field "$pv" '{.spec.nfs.path}')'"
          echo "SRC_HOSTPATH='$(pv_field "$pv" '{.spec.local.path}')'"
          echo "OLD_CLASS='$(class_of "$pvc")'"
          echo "OLD_SIZE='$(pvc_field "$pvc" '{.spec.resources.requests.storage}')'"
          echo "OLD_MODE='$(pvc_field "$pvc" '{.spec.accessModes[0]}')'"
        } >"$(state_file "$unit" "$pvc")"
      fi
      pass "recorded old volume of $pvc: PV $pv ($kind)"
    else
      skip "state for $pvc already recorded"
    fi
    kw patch pv "$pv" --type merge -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}' >/dev/null
    if [ "$DRY_RUN" = 1 ] || [ "$(pv_field "$pv" '{.spec.persistentVolumeReclaimPolicy}')" = Retain ]; then
      pass "PV $pv has reclaim policy Retain"
    else
      fail "PV $pv is not Retain"
    fi
  done
  stop_if_failed protect
}

# probe_mount PVC: a short pod mounts the claim and lists it. A static NFS PV
# binds without anyone checking the export, so a missing dataset or share would
# otherwise only show as a copy Job stuck in ContainerCreating.
probe_mount() {
  local pod="migrate-probe-$1" phase i
  [ "$DRY_RUN" = 1 ] && return 0
  kw -n "$NS" delete pod "$pod" --ignore-not-found --wait=true >/dev/null
  kw_stdin -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  labels: {app.kubernetes.io/name: volume-migration}
spec:
  restartPolicy: Never
  containers:
    - name: probe
      image: $JOB_IMAGE
      command: ["sh", "-c", "ls /data >/dev/null && touch /data/.migrate-probe && rm /data/.migrate-probe"]
      volumeMounts: [{name: data, mountPath: /data}]
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: $1}
YAML
  for i in $(seq 1 24); do
    phase="$(k -n "$NS" get pod "$pod" -o 'jsonpath={.status.phase}' 2>/dev/null)"
    [ "$phase" = Succeeded ] && break
    [ "$phase" = Failed ] && break
    sleep 5
  done
  if [ "$phase" != Succeeded ]; then
    k -n "$NS" get events --field-selector "involvedObject.name=$pod" -o 'jsonpath={range .items[*]}{.reason}: {.message}{"\n"}{end}' 2>/dev/null | tail -n 3 >&2
    kw -n "$NS" delete pod "$pod" --ignore-not-found --wait=false >/dev/null
    return 1
  fi
  kw -n "$NS" delete pod "$pod" --ignore-not-found --wait=false >/dev/null
  pass "the export of $1 mounts and is writable"
}

phase_swap() {
  local pvc
  for pvc in $V_PVCS; do
    if migrated "$pvc"; then
      skip "PVC $pvc is already on truenas-iscsi"
      continue
    fi
    if [ "$DRY_RUN" != 1 ]; then
      load_state "$pvc" || {
        fail "no state for $pvc: run protect first"
        continue
      }
      [ "$(pv_field "$OLD_PV" '{.spec.persistentVolumeReclaimPolicy}')" = Retain ] || {
        fail "PV $OLD_PV is not Retain: refusing to delete PVC $pvc"
        continue
      }
      no_pods_using "$pvc" || {
        fail "a pod still mounts $pvc"
        continue
      }
    fi
    if [ -n "$V_STS" ]; then
      # The volumeClaimTemplate is immutable. Orphan-delete the StatefulSet; Flux
      # recreates it from the PR at cutover. The pod is already stopped.
      kw -n "$NS" delete statefulset "$V_STS" --cascade=orphan --ignore-not-found >/dev/null
      pass "StatefulSet $V_STS deleted with --cascade=orphan"
    fi
    kw -n "$NS" delete pvc "$pvc" --ignore-not-found --wait=true --timeout=300s >/dev/null && pass "old PVC $pvc deleted (PV and data stay)" || {
      fail "could not delete PVC $pvc"
      continue
    }
    if [ -n "$V_STATIC_PV" ]; then
      # The static PV comes from the PR manifest, and it is applied before the PVC.
      kind_doc "$REPO_ROOT/$V_MANIFEST" PersistentVolume "$V_STATIC_PV" | kw_stdin apply -f - >/dev/null && pass "static PV $V_STATIC_PV applied" || {
        fail "could not create PV $V_STATIC_PV: is the PR manifest checked out?"
        continue
      }
    fi
    new_pvc_manifest "$pvc" | kw_stdin -n "$NS" apply -f - >/dev/null && pass "new PVC $pvc applied" || {
      fail "could not create PVC $pvc"
      continue
    }
    [ "$DRY_RUN" = 1 ] || kw -n "$NS" wait "pvc/$pvc" --for=jsonpath='{.status.phase}'=Bound --timeout=300s >/dev/null &&
      pass "PVC $pvc is Bound ($V_NEW_CLASS ${V_STATIC_PV:-truenas-iscsi})" || fail "PVC $pvc did not bind"
    [ -z "$V_STATIC_PV" ] || probe_mount "$pvc" || fail "the export of $V_STATIC_PV cannot be mounted (is the TrueNAS play applied and the share there?)"
  done
  stop_if_failed swap
}

phase_copy() {
  local pvc
  for pvc in $V_PVCS; do
    if [ "$DRY_RUN" != 1 ] && ! migrated "$pvc"; then
      fail "PVC $pvc is not on iSCSI yet: run swap first"
      continue
    fi
    run_job "migrate-copy-$pvc" "$pvc" forward copy.sh "$COPY_TIMEOUT" "PLAIN_ATTRS=$V_PLAIN_ATTRS" && pass "copy of $pvc finished" || fail "copy of $pvc"
  done
  stop_if_failed copy
}

phase_verify() {
  local pvc mode="${VERIFY_MODE:-$V_VERIFY}"
  for pvc in $V_PVCS; do
    REDO=1 run_job "migrate-verify-$pvc" "$pvc" check verify.sh "$VERIFY_TIMEOUT" "MODE=$mode" "SEED=$pvc" && pass "verify of $pvc" || fail "verify of $pvc"
    if [ "$V_GENERATED" = postgres ]; then note "database files compared; row counts are compared again at cutover"; fi
  done
  stop_if_failed verify
  echo "PASS: $unit is copied and verified. The workload is still down."
  echo "Next: merge the PR, then: migrate-volume.sh $unit cutover"
}

git_on_main() { # file pattern-count
  git -C "$REPO_ROOT" fetch -q origin main 2>/dev/null || {
    fail "git fetch origin main failed"
    return 1
  }
  local tmp
  tmp="$(mktemp)"
  git -C "$REPO_ROOT" show "origin/main:$1" >"$tmp" 2>/dev/null || {
    rm -f "$tmp"
    fail "origin/main has no $1"
    return 1
  }
  if [ -n "$V_MANIFEST" ]; then
    local pvc doc
    for pvc in $V_PVCS; do
      doc="$(pvc_doc "$tmp" "$pvc")"
      if [ "$(doc_field "$doc" storageClassName)" = "$V_NEW_CLASS" ] && [ "$(doc_access_mode "$doc")" = "$V_NEW_ACCESS" ]; then
        pass "origin/main: PVC $pvc is '$V_NEW_CLASS', $V_NEW_ACCESS"
      else
        fail "origin/main still has the old PVC $pvc: merge the PR first"
      fi
    done
  else
    if grep -q 'truenas-iscsi' "$tmp"; then pass "origin/main: $1 uses truenas-iscsi"; else fail "origin/main: $1 is not migrated: merge the PR first"; fi
  fi
  rm -f "$tmp"
}

resume_all() {
  local ks r n cur
  reconcile_source
  stop_if_failed resume-source
  resume_flux
  [ -z "$V_HELMRELEASE" ] || patch_suspend helmrelease "$V_HELMRELEASE" false
  [ -z "$V_PAUSE" ] || kw -n "$NS" patch "$V_PAUSE" --type merge -p '{"spec":{"paused":false}}' >/dev/null
  if [ -n "$V_HELMRELEASE" ]; then
    reset_helmrelease "$V_HELMRELEASE"
    wait_flux_ready helmrelease "$V_HELMRELEASE" || FAILED=1
  fi
  for ks in $(flux_kustomizations); do wait_ks_ready "$ks" || FAILED=1; done
  stop_if_failed resume-ready
  # Operator-managed workloads come back by themselves when un-paused.
  if [ -z "$V_PAUSE" ]; then
    for r in $V_SCALE; do
      n="$(saved_replicas "$r")"
      [ -n "$n" ] || n=1
      cur="$(k -n "$NS" get "$r" -o 'jsonpath={.spec.replicas}' 2>/dev/null)"
      if [ "$cur" != "$n" ]; then scale_to "$r" "$n"; fi
      [ "$n" = 0 ] && {
        note "$r was at 0 replicas before the move and stays there"
        continue
      }
      [ "$DRY_RUN" = 1 ] || kw -n "$NS" rollout status "$r" --timeout=900s >/dev/null && pass "$r is rolled out" || fail "$r did not roll out"
    done
  fi
}

phase_cutover() {
  local pvc
  for pvc in $V_PVCS; do
    [ "$DRY_RUN" = 1 ] || migrated "$pvc" || fail "PVC $pvc is not on iSCSI: finish the earlier phases first"
  done
  stop_if_failed cutover
  git_on_main "${V_MANIFEST:-$V_GITCHECK}"
  stop_if_failed cutover
  confirm "Resume Flux and start $V_SCALE?"
  resume_all
  if [ "$V_GENERATED" = postgres ]; then
    [ "$DRY_RUN" = 1 ] || kw -n "$NS" wait pod/home-assistant-postgres-0 --for=condition=Ready --timeout=600s >/dev/null && pass "PostgreSQL pod is Ready" || fail "PostgreSQL pod is not Ready"
    after="$(pg_counts)"
    before="$(cat "$UDIR/pg-counts.txt" 2>/dev/null)"
    if [ -n "$before" ] && [ -n "$after" ]; then
      # shellcheck disable=SC2086
      set -- $before
      b1=$1 b2=$2 b3=$3
      # shellcheck disable=SC2086
      set -- $after
      if [ "$1" -ge "$b1" ] && [ "$2" -ge "$b2" ] && [ "$3" -ge "$b3" ]; then pass "row counts did not drop (before: $before after: $after)"; else fail "row counts dropped (before: $before after: $after)"; fi
    else
      fail "could not compare row counts (before: '${before}' after: '${after}')"
    fi
    for r in $V_STOP_FIRST; do
      n="$(saved_replicas "$r")"
      scale_to "$r" "${n:-1}"
      pass "$r scaled back to ${n:-1}"
    done
  fi
  stop_if_failed cutover
  echo "PASS: $unit is on truenas-iscsi and running."
  if [ "$V_VELERO" = yes ]; then
    echo "Next (Velero scope): migrate-volume.sh $unit backup-check"
  fi
  echo "The old volume is kept: PV and Synology directory stay until you remove them by hand."
}

phase_backup_check() {
  [ "$V_VELERO" = yes ] || {
    skip "$unit is not in the Velero offsite scope"
    return 0
  }
  need_cmd velero
  local backup="migrate-$unit-$(date -u +%Y%m%d%H%M%S)" pvc n
  confirm "Create Velero backup $backup of every offsite-labelled PVC?"
  kw -n velero get schedules.velero.io velero-offsite >/dev/null
  if [ "$DRY_RUN" = 1 ]; then
    echo "DRY-RUN: velero backup create $backup --from-schedule velero-offsite --namespace velero --wait"
    return 0
  fi
  velero backup create "$backup" --from-schedule velero-offsite --namespace velero --wait || true
  [ "$(k -n velero get backups.velero.io "$backup" -o 'jsonpath={.status.phase}')" = Completed ] && pass "backup $backup Completed" || fail "backup $backup did not complete: velero backup logs $backup"
  for pvc in $V_VELERO_PVCS; do
    n="$(k -n velero get datauploads.velero.io -l "velero.io/backup-name=$backup" \
      -o "jsonpath={range .items[?(@.spec.sourcePVC==\"$pvc\")]}{.status.phase}{\"\\n\"}{end}" | grep -c '^Completed$')"
    [ "${n:-0}" -ge 1 ] && pass "DataUpload of $pvc Completed" || fail "no Completed DataUpload for $pvc in $backup"
  done
  stop_if_failed backup-check
  echo "PASS: $unit is backed up offsite. Optionally run: infrastructure/base/velero/scripts/restore-check.sh $backup"
}

phase_rollback() {
  confirm "Roll $unit back to its old volume? The new volume is kept on TrueNAS."
  phase_quiesce
  local pvc
  for pvc in $V_PVCS; do
    if [ "$DRY_RUN" != 1 ]; then load_state "$pvc" || {
      fail "no state for $pvc: nothing to roll back to"
      continue
    }; fi
    if [ "$DRY_RUN" != 1 ] && [ "$(pvc_field "$pvc" '{.spec.volumeName}')" = "$OLD_PV" ]; then
      # Not only to save time: a claimRef without a UID on a PV that is bound makes Kubernetes mark the PVC Lost.
      skip "PVC $pvc is already bound to its old volume $OLD_PV"
      continue
    fi
    if migrated "$pvc" && [ "$COPY_BACK" = 1 ]; then
      REDO=1 run_job "migrate-back-$pvc" "$pvc" back copy.sh "$COPY_TIMEOUT" && pass "data copied back to the old volume" || {
        fail "copy back of $pvc"
        continue
      }
    fi
    [ -z "$V_STS" ] || kw -n "$NS" delete statefulset "$V_STS" --cascade=orphan --ignore-not-found >/dev/null
    if migrated "$pvc"; then
      # The pod of a finished Job still uses the PVC, and a PVC in use is never removed.
      kw -n "$NS" delete job "migrate-copy-$pvc" "migrate-verify-$pvc" "migrate-back-$pvc" --ignore-not-found --wait=true >/dev/null
      kw -n "$NS" delete pvc "$pvc" --ignore-not-found --wait=true --timeout=300s >/dev/null && pass "new PVC $pvc deleted (the zvol stays: Retain)" || {
        fail "could not delete PVC $pvc"
        continue
      }
    fi
    # The PV names the PVC, not the other way round: Flux removes a volumeName that kubectl set, the API server
    # refuses that on a bound PVC, and resume would never get a Ready Kustomization.
    kw patch pv "${OLD_PV:-OLD_PV}" --type json \
      -p "[{\"op\":\"add\",\"path\":\"/spec/claimRef\",\"value\":{\"namespace\":\"$NS\",\"name\":\"$pvc\"}}]" >/dev/null
    kw_stdin -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: $pvc
  namespace: $NS
spec:
  accessModes: [${OLD_MODE:-ReadWriteMany}]
  storageClassName: ${OLD_CLASS:-nfs}
  resources:
    requests:
      storage: ${OLD_SIZE:-1Gi}
YAML
    [ "$DRY_RUN" = 1 ] || {
      kw -n "$NS" wait "pvc/$pvc" --for=jsonpath='{.status.phase}'=Bound --timeout=300s >/dev/null &&
        [ "$(pvc_field "$pvc" '{.spec.volumeName}')" = "$OLD_PV" ]
    } &&
      pass "old PVC $pvc is Bound to ${OLD_PV:-OLD_PV} again" || fail "PVC $pvc is not bound to its old volume ${OLD_PV:-OLD_PV}"
  done
  stop_if_failed rollback
  echo "PASS: rolled back. The workload is still down and Flux is suspended."
  echo "Now revert the PR of $unit and merge the revert, then run: migrate-volume.sh $unit resume"
}

phase_resume() {
  confirm "Resume Flux and start $V_SCALE?"
  resume_all
  stop_if_failed resume
  echo "PASS: $unit resumed"
}

phase_status() {
  local pvc f
  for pvc in $V_PVCS; do
    echo "--- $pvc: class $(class_of "$pvc"), phase $(pvc_field "$pvc" '{.status.phase}'), mounted by: $(pods_using "$pvc" | tr '\n' ' ')"
    f="$(state_file "$unit" "$pvc")"
    [ -f "$f" ] && sed 's/^/    /' "$f" || echo "    no state file (protect has not run)"
  done
  local ks
  for ks in $(flux_kustomizations); do echo "Kustomization $ks suspend=$(k -n "$NS" get kustomization "$ks" -o 'jsonpath={.spec.suspend}' 2>/dev/null)"; done
  for r in $V_SCALE; do echo "$r replicas=$(k -n "$NS" get "$r" -o 'jsonpath={.spec.replicas}' 2>/dev/null) saved=$(saved_replicas "$r")"; done
}

case "${phase:-all}" in
  all)
    phase_preflight
    phase_quiesce
    phase_protect
    phase_swap
    phase_copy
    phase_verify
    ;;
  preflight) phase_preflight ;;
  quiesce) phase_quiesce ;;
  protect) phase_protect ;;
  swap) phase_swap ;;
  copy) phase_copy ;;
  verify) phase_verify ;;
  cutover) phase_cutover ;;
  backup-check) phase_backup_check ;;
  rollback) phase_rollback ;;
  resume) phase_resume ;;
  status) phase_status ;;
  *) die "unknown phase: $phase" ;;
esac
