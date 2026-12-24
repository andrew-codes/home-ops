#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2015,SC2155,SC2029
# Moves the iSCSI sessions of every volume from the old TrueNAS address to the
# storage network (VLAN 20), one workload at a time. Captain-run: it scales
# workloads down and up, and suspends their Flux Kustomizations and `default` for it.
# Agent sessions never run it. See ../README.md, "Moving iSCSI to the storage network".
#
#   portal-cutover.sh status                  # read-only: where each volume's session points
#   portal-cutover.sh preflight               # read-only checks before anything moves
#   portal-cutover.sh restart-controller      # restarts the CSI controller so it reads the new portal
#   portal-cutover.sh canary                  # a scratch PVC and pod; its session must use the storage portal
#   portal-cutover.sh recycle <unit>|all      # stop, detach, start again: the new session uses the storage portal
#   portal-cutover.sh verify                  # read-only: every iSCSI attachment uses the storage portal
#
# Options: --dry-run prints each change instead of making it, --yes skips the
# confirmation. Every phase prints PASS or FAIL per check, a last PASS or FAIL
# line, exits 1 on a failure, and can be started again.
#
# The cutover has run: every iSCSI attachment is on the storage portal. The NFS
# volume home-assistant-config is not part of it. status needs no cable. Every
# other phase needs the storage cables plugged in (the NAS port and the pve-next
# port) and refuses to run until the captain sets STORAGE_LINKS_CABLED=confirmed.
# preflight proves from the node that both addresses answer on TCP 3260, and
# checks the portal's listen list when TRUENAS_SSH is set. verify runs after the
# recycle and lists every iSCSI attachment.
#
# Why recycle: a volume's session is created at attach time (ControllerPublish),
# from the portal the controller was started with, and a VolumeAttachment keeps
# its old portal even across a reboot. Only a new attachment takes the new one.
# Units are the rows of volumes.sh that are on truenas-iscsi; home-assistant-config
# is an NFS PV and is skipped. A trap puts the replicas and Flux back if the
# script is interrupted or a step fails.
#
# Environment: STORAGE_PORTAL (default 192.168.20.1:3260), OLD_PORTAL (default
# 10.5.90.74:3260), NODE (default k8s-main), JOB_IMAGE, TRUENAS_SSH (optional:
# also checks the portal on TrueNAS).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=volumes.sh
. "$HERE/volumes.sh"

STORAGE_PORTAL="${STORAGE_PORTAL:-192.168.20.1:3260}"
OLD_PORTAL="${OLD_PORTAL:-10.5.90.74:3260}"
NODE="${NODE:-k8s-main}"
JOB_IMAGE="${JOB_IMAGE:-alpine:3.22}"
CSI_NS="${CSI_NS:-truenas-csi}"
CANARY_NS="${CANARY_NS:-portal-canary}"
CLASS="${ISCSI_CLASS:-truenas-iscsi}"
PDIR="$STATE_DIR/portal-cutover"
# Units the cutover moves: every unit on the iSCSI class.
CUTOVER_UNITS=()
for u in "${VOLUME_ORDER[@]}" "${MADE_ON_ISCSI[@]}" "${RETIRED_FROM_GIT[@]}"; do
  [ "$u" = "$STAYS_ON_NFS" ] || CUTOVER_UNITS+=("$u")
done

phase=""
unit_arg=""
for a in "$@"; do
  case "$a" in
    -h | --help)
      sed -n '2,/^set -uo pipefail/{/^set -uo pipefail/!p;}' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    --dry-run) DRY_RUN=1 ;;
    --yes) ASSUME_YES=1 ;;
    status | preflight | restart-controller | canary | recycle | verify) phase="$a" ;;
    *) unit_arg="$a" ;;
  esac
done
[ -n "$phase" ] || die "usage: portal-cutover.sh status|preflight|restart-controller|canary|recycle <unit>|all|verify [--dry-run] [--yes]"
need_cmd "$KUBECTL"
[ "$DRY_RUN" = 1 ] || mkdir -p "$PDIR"

# --- the cable gate --------------------------------------------------------

# Every phase but status puts load on the storage address or needs it to answer.
cable_gate() {
  if [ "${STORAGE_LINKS_CABLED:-}" != confirmed ]; then
    printf 'PAUSED: the storage cables are not confirmed. Plug the NAS NIC 2 and the pve-next spare port in,\n' >&2
    printf 'check the link (nx run truenas:storage-verify, nx run pve:verify-storage), then run this with\n' >&2
    printf 'STORAGE_LINKS_CABLED=confirmed. Nothing was changed.\n' >&2
    exit 2
  fi
}

# --- lookups ---------------------------------------------------------------

provisioner() { k get sc "$CLASS" -o 'jsonpath={.provisioner}' 2>/dev/null; }

# One line per VolumeAttachment of the driver: name|pv|node|portal|attached. A failed read exits 2, so no caller
# takes a failure for an empty list.
attachments_checked() {
  local drv raw
  drv="$(k get sc "$CLASS" -o 'jsonpath={.provisioner}')" || return 2
  raw="$(k get volumeattachment -o 'jsonpath={range .items[*]}{.metadata.name}{"|"}{.spec.source.persistentVolumeName}{"|"}{.spec.nodeName}{"|"}{.spec.attacher}{"|"}{.status.attachmentMetadata.targetPortal}{"|"}{.status.attached}{"\n"}{end}')" || return 2
  printf '%s\n' "$raw" | awk -F'|' -v drv="$drv" '$4 == drv { print $1 "|" $2 "|" $3 "|" $5 "|" $6 }'
}
attachments() { attachments_checked 2>/dev/null || true; }

# Whether a claim is unused and detached: 0 yes, 1 a pod, the node or an attachment still uses it, 2 a read failed.
# The skip needs every read to succeed, so a lookup that fails cannot pass for an empty answer.
claim_unused_detached() { # PVC PV
  local pvc="$1" pv="$2" pods node atts
  [ -n "$pv" ] || return 2
  pods="$(k -n "$NS" get pods --field-selector 'status.phase!=Succeeded,status.phase!=Failed' \
    -o 'jsonpath={range .items[*]}{.metadata.name}{"|"}{range .spec.volumes[*]}{.persistentVolumeClaim.claimName}{","}{end}{"\n"}{end}')" || return 2
  node="$(k get node "$NODE" -o 'jsonpath={.status.volumesInUse}')" || return 2
  atts="$(attachments_checked)" || return 2
  printf '%s\n' "$pods" | awk -F'|' -v want="$pvc" '{ n = split($2, a, ","); for (i = 1; i <= n; i++) if (a[i] == want) found = 1 } END { exit found }' || return 1
  printf '%s' "$node" | grep -q -- "$pv" && return 1
  printf '%s\n' "$atts" | awk -F'|' -v pv="$pv" '$2 == pv { found = 1 } END { exit found }' || return 1
  return 0
}

pv_of_pvc() { pvc_field "$1" '{.spec.volumeName}'; }

controller_deploy() {
  k -n "$CSI_NS" get deploy -o 'jsonpath={range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null | grep -m1 controller
}

# node_reaches HOST PORT: a pod on the node's own network opens the port. This is the
# only way to prove the path from the node without ssh to it.
node_reaches() {
  local target="$1" name="portal-probe-$$"
  [ "$DRY_RUN" = 1 ] && {
    note "dry run: would open $target from a pod on $NODE's network"
    return 0
  }
  kw run "$name" -n "$NS" --restart=Never --image="$JOB_IMAGE" \
    --overrides="{\"spec\":{\"hostNetwork\":true,\"nodeName\":\"$NODE\",\"restartPolicy\":\"Never\"}}" \
    --command -- sh -c "nc -z -w 5 ${target%:*} ${target#*:}" >/dev/null 2>&1 || return 1
  local waited=0 s
  while :; do
    s="$(k -n "$NS" get pod "$name" -o 'jsonpath={.status.phase}' 2>/dev/null)"
    [ "$s" = Succeeded ] || [ "$s" = Failed ] && break
    waited=$((waited + 3))
    [ "$waited" -gt 90 ] && break
    sleep 3
  done
  k -n "$NS" delete pod "$name" --ignore-not-found --wait=false >/dev/null 2>&1
  [ "$s" = Succeeded ]
}

# --- status and verify -----------------------------------------------------

show_attachments() {
  local line n pv node portal attached
  while IFS='|' read -r n pv node portal attached; do
    [ -n "$n" ] || continue
    printf '  %-12s %-44s %s\n' "${portal:-unknown}" "$pv" "attached=$attached"
  done < <(attachments)
}

phase_status() {
  note "storage portal $STORAGE_PORTAL, old portal $OLD_PORTAL"
  local total old new
  total="$(attachments | grep -c .)"
  old="$(attachments | awk -F'|' -v p="$OLD_PORTAL" '$4 == p' | grep -c .)"
  new="$(attachments | awk -F'|' -v p="$STORAGE_PORTAL" '$4 == p' | grep -c .)"
  note "$total attachment(s) of $(provisioner): $new on the storage portal, $old on the old one"
  show_attachments
  note "HelmRelease portal: $(k -n "$CSI_NS" get helmrelease truenas-csi -o 'jsonpath={.spec.values.truenas.iscsiPortal}' 2>/dev/null)"
}

phase_verify() {
  local n pv node portal attached count=0
  while IFS='|' read -r n pv node portal attached; do
    [ -n "$n" ] || continue
    count=$((count + 1))
    if [ "$portal" = "$STORAGE_PORTAL" ]; then
      pass "$pv is attached through $portal"
    else
      fail "$pv is attached through ${portal:-an unknown portal}, not $STORAGE_PORTAL (recycle its workload)"
    fi
  done < <(attachments)
  if [ "$count" = 0 ]; then
    skip "no attachments of $(provisioner) yet"
  fi
  local bad
  bad="$(k get pods -A --field-selector 'status.phase!=Running,status.phase!=Succeeded' --no-headers 2>/dev/null | grep -c .)"
  [ "${bad:-0}" = 0 ] && pass "no pod is stuck outside Running or Succeeded" || fail "$bad pod(s) are not Running or Succeeded"
  if [ "$FAILED" = 0 ]; then
    echo "PASS: every iSCSI attachment uses $STORAGE_PORTAL. Next: TRUENAS_ISCSI_PATH=storage ... nx run truenas:deploy, then nx run truenas:storage-verify"
  else
    echo "FAIL: some attachments still use the old portal. Do not remove it from TrueNAS yet." >&2
    exit 1
  fi
}

# --- preflight -------------------------------------------------------------

phase_preflight() {
  cable_gate
  local not_ready
  not_ready="$(k get nodes -o 'jsonpath={range .items[*]}{.metadata.name}{" "}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}' 2>/dev/null | grep -vc ' True$')"
  [ "${not_ready:-1}" = 0 ] && pass "every node is Ready" || fail "a node is not Ready"

  local portal
  portal="$(k -n "$CSI_NS" get helmrelease truenas-csi -o 'jsonpath={.spec.values.truenas.iscsiPortal}' 2>/dev/null)"
  [ "$portal" = "$STORAGE_PORTAL" ] && pass "the HelmRelease points the driver at $STORAGE_PORTAL" ||
    fail "the HelmRelease has iscsiPortal '${portal:-unset}', not $STORAGE_PORTAL (merge the flip pull request first)"

  local bad total
  bad="$(k -n "$CSI_NS" get pods -o 'jsonpath={range .items[*]}{.metadata.name}{" "}{.status.containerStatuses[*].ready}{"\n"}{end}' 2>/dev/null | grep -c false)"
  total="$(k -n "$CSI_NS" get pods --no-headers 2>/dev/null | wc -l | tr -d ' ')"
  [ "${total:-0}" -gt 0 ] && [ "${bad:-1}" = 0 ] && pass "all $total truenas-csi pods are ready" || fail "truenas-csi pods are missing or not ready"

  node_reaches "$STORAGE_PORTAL" && pass "$NODE reaches $STORAGE_PORTAL" || fail "$NODE does not reach $STORAGE_PORTAL (cable, VLAN, NAS address: nx run truenas:storage-verify)"
  node_reaches "$OLD_PORTAL" && pass "$NODE still reaches $OLD_PORTAL (the old path stays up until the end)" || fail "$NODE does not reach $OLD_PORTAL: running volumes would lose their session"

  if [ -n "${TRUENAS_SSH:-}" ]; then
    local ips
    ips="$(ssh "$TRUENAS_SSH" "midclt call iscsi.portal.query" 2>/dev/null)"
    printf '%s' "$ips" | grep -q "${STORAGE_PORTAL%:*}" && printf '%s' "$ips" | grep -q "${OLD_PORTAL%:*}" &&
      pass "the TrueNAS portal listens on both addresses" ||
      fail "the TrueNAS portal does not listen on both addresses (TRUENAS_ISCSI_PATH=both ... nx run truenas:deploy)"
  else
    skip "TRUENAS_SSH is not set: the portal's listen list on TrueNAS is not checked here (nx run truenas:storage-verify checks it)"
  fi

  local u
  for u in "${CUTOVER_UNITS[@]}"; do
    load_volume "$u" || continue
    [ -n "$V_KUSTOMIZATION" ] && k -n "$NS" get kustomization "$V_KUSTOMIZATION" >/dev/null 2>&1 &&
      pass "unit $u: Kustomization $V_KUSTOMIZATION exists" || fail "unit $u: Kustomization $V_KUSTOMIZATION is missing"
  done
  note "attachments before the cutover:"
  show_attachments
  [ "$FAILED" = 0 ] && echo "PASS: preflight" || {
    echo "FAIL: preflight" >&2
    exit 1
  }
}

# --- the controller --------------------------------------------------------

phase_restart_controller() {
  cable_gate
  local deploy
  deploy="$(controller_deploy)"
  [ -n "$deploy" ] || die "no controller Deployment in namespace $CSI_NS"
  local portal
  portal="$(k -n "$CSI_NS" get helmrelease truenas-csi -o 'jsonpath={.spec.values.truenas.iscsiPortal}' 2>/dev/null)"
  [ "$portal" = "$STORAGE_PORTAL" ] || die "the HelmRelease has iscsiPortal '${portal:-unset}', not $STORAGE_PORTAL. Merge the flip pull request and let Flux apply it first."
  confirm "Restart $deploy so it reads the new portal? (running volumes keep their sessions)"
  kw -n "$CSI_NS" rollout restart "deployment/$deploy" >/dev/null
  [ "$DRY_RUN" = 1 ] || kw -n "$CSI_NS" rollout status "deployment/$deploy" --timeout=300s >/dev/null && pass "$deploy restarted" || fail "$deploy did not roll out"
  [ "$FAILED" = 0 ] && echo "PASS: the controller reads $STORAGE_PORTAL. Next: canary" || {
    echo "FAIL: restart-controller" >&2
    exit 1
  }
}

# --- the canary ------------------------------------------------------------

canary_manifests() {
  cat <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: $CANARY_NS
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: canary
  namespace: $CANARY_NS
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: $CLASS
  resources:
    requests:
      storage: 1Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: canary
  namespace: $CANARY_NS
spec:
  restartPolicy: Never
  nodeName: $NODE
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
  containers:
    - name: writer
      image: $JOB_IMAGE
      command: ["sh", "-c", "echo storage-network > /data/canary && cat /data/canary && sleep 3600"]
      volumeMounts:
        - { name: data, mountPath: /data }
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: canary
EOF
}

phase_canary() {
  cable_gate
  kw delete namespace "$CANARY_NS" --ignore-not-found --wait=true >/dev/null
  canary_manifests | kw_stdin apply -f - >/dev/null
  if [ "$DRY_RUN" = 1 ]; then
    note "dry run: would wait for the canary pod, then read its VolumeAttachment"
    echo "PASS: canary (dry run)"
    return 0
  fi
  wait_until 300 "the canary pod is Running" bash -c "[ \"\$($KUBECTL -n $CANARY_NS get pod canary -o 'jsonpath={.status.phase}')\" = Running ]"
  local pv portal
  pv="$(k -n "$CANARY_NS" get pvc canary -o 'jsonpath={.spec.volumeName}' 2>/dev/null)"
  portal="$(attachments | awk -F'|' -v pv="$pv" '$2 == pv { print $4 }')"
  [ "$portal" = "$STORAGE_PORTAL" ] && pass "the canary volume $pv is attached through $portal" ||
    fail "the canary volume $pv is attached through '${portal:-unknown}', not $STORAGE_PORTAL: restart-controller, then run the canary again"
  [ "$(k -n "$CANARY_NS" logs canary 2>/dev/null)" = storage-network ] && pass "the pod wrote and read a file on it" || fail "the pod could not write the volume"
  kw delete namespace "$CANARY_NS" --wait=false >/dev/null
  note "the zvol of the canary stays on TrueNAS (reclaim Retain): fast/k8s/$pv. Remove it and its target by hand."
  if [ "$FAILED" = 0 ]; then
    printf 'canary passed at %s for %s\n' "$(date -u +%FT%TZ)" "$STORAGE_PORTAL" >"$PDIR/canary.ok"
    echo "PASS: canary. A new attachment takes $STORAGE_PORTAL. Next: recycle <unit>"
  else
    rm -f "$PDIR/canary.ok"
    echo "FAIL: canary" >&2
    exit 1
  fi
}

# --- recycle ---------------------------------------------------------------

# The unit being recycled, so the trap can put it back.
ACTIVE_UNIT=""
UDIR=""
replicas_file=""

scale_to() { kw -n "$NS" scale "$1" --replicas="$2" >/dev/null; }
saved_replicas() { awk -v r="$1" '$1 == r { print $2 }' "$replicas_file" 2>/dev/null; }

save_replicas() {
  local r n
  for r in $V_STOP_FIRST $V_SCALE; do
    n="$(k -n "$NS" get "$r" -o 'jsonpath={.spec.replicas}' 2>/dev/null)"
    [ -n "$n" ] || n=1
    if [ "$n" = 0 ] && grep -q "^$r " "$replicas_file" 2>/dev/null; then
      note "keeping saved replicas of $r: $(saved_replicas "$r")"
      continue
    fi
    if [ "$DRY_RUN" != 1 ]; then
      { grep -v "^$r " "$replicas_file" 2>/dev/null || true; } >"$replicas_file.new"
      echo "$r $n" >>"$replicas_file.new"
      mv "$replicas_file.new" "$replicas_file"
    fi
    note "saved replicas of $r: $n"
  done
}

# Puts the unit back: replicas to what they were, Flux and the operator running.
restore_unit() {
  [ -n "$ACTIVE_UNIT" ] || return 0
  load_volume "$ACTIVE_UNIT" || return 0
  local r n flux=resumed
  resume_flux || flux="NOT resumed, see above"
  for r in $V_SCALE $V_STOP_FIRST; do
    n="$(saved_replicas "$r")"
    [ -n "$n" ] && [ "$n" != 0 ] && scale_to "$r" "$n"
  done
  [ -z "$V_PAUSE" ] || kw -n "$NS" patch "$V_PAUSE" --type merge -p '{"spec":{"paused":false}}' >/dev/null
  [ -z "$V_HELMRELEASE" ] || patch_suspend helmrelease "$V_HELMRELEASE" false
  note "unit $ACTIVE_UNIT put back: replicas restored, Flux $flux"
}

on_exit() { # [exit code, for a signal]
  local rc="${1:-$?}"
  trap - EXIT
  # A second Ctrl-C must not stop this half-way: nothing else resumes `default`, or scales the app up.
  trap '' HUP INT TERM PIPE
  # A signal that arrives inside wait_until finds its output sent to /dev/null.
  exec >&3 2>&4
  if [ -n "$ACTIVE_UNIT" ]; then
    note "stopped inside unit $ACTIVE_UNIT: putting it back"
    restore_unit
  fi
  [ $# = 0 ] || echo "FAIL: interrupted. Run the same command again." >&2
  exit "$rc"
}

# A PV counts as in use by the node while the kubelet lists it in volumesInUse.
node_released() { ! k get node "$NODE" -o 'jsonpath={.status.volumesInUse}' 2>/dev/null | grep -q "$1"; }
# An attachment is there before the driver has attached the volume, and it has no portal until then.
volume_attached() { attachments | awk -F'|' -v pv="$1" '$2 == pv && $5 == "true" { found = 1 } END { exit !found }'; }
no_attachment_for() { ! attachments | awk -F'|' -v pv="$1" '$2 == pv { found = 1 } END { exit !found }'; }

recycle_unit() {
  local unit="$1"
  load_volume "$unit" || die "unknown unit: $unit (units: ${CUTOVER_UNITS[*]})"
  in_list "$unit" "${CUTOVER_UNITS[*]}" || die "$unit is not an iSCSI unit (home-assistant-config stays on NFS)"
  UDIR="$PDIR/$unit"
  [ "$DRY_RUN" = 1 ] || mkdir -p "$UDIR"
  replicas_file="$UDIR/replicas.txt"

  local pvc pvs="" pv portal
  for pvc in $V_PVCS; do
    pv="$(pv_of_pvc "$pvc")"
    [ "$DRY_RUN" = 1 ] || [ -n "$pv" ] || {
      fail "PVC $pvc has no volume"
      return 1
    }
    pvs="$pvs $pv"
  done
  # A unit with no workload in git, whose claims no pod mounts and that is detached, has no session to move. A
  # workload added later attaches through the storage portal. Waiting for a reattach would abort `recycle all`
  # at this unit. A unit that has a workload is always recycled. A read that fails stops this unit before anything
  # is changed: it is not taken for a claim that is unused.
  local unused=1 rc
  [ -z "$V_SCALE" ] && [ -z "$V_STOP_FIRST" ] || unused=0
  for pvc in $V_PVCS; do
    [ "$unused" = 1 ] || break
    pv="$(pv_of_pvc "$pvc")"
    claim_unused_detached "$pvc" "$pv"
    rc=$?
    case $rc in
      0) ;;
      1) unused=0 ;;
      *)
        fail "could not read the state of $pvc: unit $unit is not changed. Fix the read and run the same command again."
        return 1
        ;;
    esac
  done
  if [ "$unused" = 1 ] && [ -n "$pvs" ]; then
    RECYCLE_SKIPPED=1
    skip "unit $unit has no pod and its volumes are detached: nothing to recycle"
    return 0
  fi
  # Already on the storage portal: nothing to do.
  local all_new=1
  for pv in $pvs; do
    portal="$(attachments | awk -F'|' -v pv="$pv" '$2 == pv { print $4 }')"
    [ "$portal" = "$STORAGE_PORTAL" ] || all_new=0
  done
  if [ "$all_new" = 1 ] && [ -n "$pvs" ]; then
    skip "unit $unit is already attached through $STORAGE_PORTAL"
    return 0
  fi

  confirm "Stop $V_SCALE for unit $unit (downtime starts, a few minutes)?"
  ACTIVE_UNIT="$unit"
  save_replicas
  local r
  suspend_flux
  [ -z "$V_HELMRELEASE" ] || {
    patch_suspend helmrelease "$V_HELMRELEASE" true
    pass "HelmRelease $V_HELMRELEASE suspended"
  }
  [ -z "$V_PAUSE" ] || {
    kw -n "$NS" patch "$V_PAUSE" --type merge -p '{"spec":{"paused":true}}' >/dev/null
    pass "$V_PAUSE paused (the operator will not undo the scale-down)"
  }
  for r in $V_STOP_FIRST $V_SCALE; do
    scale_to "$r" 0
    pass "$r scaled to 0"
  done
  for pvc in $V_PVCS; do
    wait_until 600 "no pod mounts $pvc" no_pods_using "$pvc" || return 1
  done
  pause_held || {
    fail "Flux was in the middle of a round and undid the pause"
    return 1
  }
  for pv in $pvs; do
    wait_until 300 "the node no longer holds $pv" node_released "$pv" || return 1
    # The attach-detach controller removes the attachment once the node lets go. Give it a
    # minute, then remove a leftover by hand: no pod and no mount is left to use it.
    local before=$FAILED
    if ! wait_until 60 "the attachment of $pv is gone" no_attachment_for "$pv"; then
      FAILED=$before
      local va
      va="$(attachments | awk -F'|' -v pv="$pv" '$2 == pv { print $1 }')"
      [ -z "$va" ] || kw delete volumeattachment "$va" --wait=true >/dev/null
      wait_until 120 "the leftover attachment of $pv is removed" no_attachment_for "$pv" || return 1
    fi
  done

  restore_unit
  ACTIVE_UNIT=""
  # A unit with no workload ends here: its claims are detached, and no workload will attach them for a reattach to wait on.
  if [ -z "$V_SCALE" ] && [ -z "$V_STOP_FIRST" ]; then
    RECYCLE_SKIPPED=1
    skip "unit $unit has no workload: its volumes are detached, nothing to reattach"
    return 0
  fi
  if [ -z "$V_PAUSE" ]; then
    for r in $V_SCALE; do
      [ "$(saved_replicas "$r")" = 0 ] && continue
      [ "$DRY_RUN" = 1 ] || kw -n "$NS" rollout status "$r" --timeout=900s >/dev/null && pass "$r is rolled out" || fail "$r did not roll out"
    done
  fi
  [ "$DRY_RUN" = 1 ] && return 0
  for pv in $pvs; do
    wait_until 300 "$pv is attached again" volume_attached "$pv" || return 1
    portal="$(attachments | awk -F'|' -v pv="$pv" '$2 == pv { print $4 }')"
    [ "$portal" = "$STORAGE_PORTAL" ] && pass "$pv is attached through $portal" || fail "$pv is attached through '${portal:-unknown}', not $STORAGE_PORTAL"
  done
  [ "$FAILED" = 0 ]
}

phase_recycle() {
  cable_gate
  if [ "$DRY_RUN" != 1 ] && [ ! -f "$PDIR/canary.ok" ]; then
    die "no passing canary on record. Run restart-controller and canary first: they prove a new attachment takes $STORAGE_PORTAL."
  fi
  [ -n "$unit_arg" ] || die "name a unit or all (units: ${CUTOVER_UNITS[*]})"
  exec 3>&1 4>&2
  trap on_exit EXIT
  trap 'on_exit 1' HUP INT TERM
  local units=()
  if [ "$unit_arg" = all ]; then units=("${CUTOVER_UNITS[@]}"); else units=("$unit_arg"); fi
  local u
  for u in "${units[@]}"; do
    note "unit $u"
    RECYCLE_SKIPPED=0
    recycle_unit "$u" || {
      restore_unit
      ACTIVE_UNIT=""
      echo "FAIL: unit $u. Fix the cause and run the same command again." >&2
      exit 1
    }
    [ "$RECYCLE_SKIPPED" = 1 ] || pass "unit $u is on $STORAGE_PORTAL"
  done
  echo "PASS: recycled ${units[*]}. Next: portal-cutover.sh verify"
}

case "$phase" in
  status) phase_status ;;
  preflight) phase_preflight ;;
  restart-controller) phase_restart_controller ;;
  canary) phase_canary ;;
  recycle) phase_recycle ;;
  verify)
    cable_gate
    phase_verify
    ;;
esac
