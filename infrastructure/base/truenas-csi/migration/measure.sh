#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2015,SC2155
# Measure how much data each volume really holds, before anything moves.
#
# The NFS PVC metrics in Grafana show the whole Synology volume for every PVC
# and the provisioner enforces no quota, so the request says nothing. This runs
# one short pod per PVC (a busybox `du`, the PVC mounted READ-ONLY), prints the
# result and saves it for preflight.sh and migrate-volume.sh.
#
#   measure.sh                 # every unit that moves (VOLUME_ORDER in volumes.sh)
#   measure.sh mqtt-data zwave # only these units
#   measure.sh --dry-run       # print what it would run
#
# It creates and deletes only pods named measure-<pvc>. It is safe to re-run.
# Result: $STATE_DIR/measure.tsv  (pvc, used bytes, files, current request).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=volumes.sh
. "$HERE/volumes.sh"

IMAGE="${MEASURE_IMAGE:-busybox:1.37}"
TIMEOUT="${MEASURE_TIMEOUT:-1800}"
units=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    --yes) ASSUME_YES=1 ;;
    -h | --help)
      sed -n '2,15p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) units+=("$a") ;;
  esac
done
[ "${#units[@]}" -gt 0 ] || units=("${VOLUME_ORDER[@]}")

need_cmd "$KUBECTL"
mkdir -p "$STATE_DIR"
out="$STATE_DIR/measure.tsv"
tmp="$(mktemp)"
[ -f "$out" ] && grep -v '^#' "$out" >"$tmp" || true

measure_pvc() {
  local pvc="$1" pod="measure-$1" phase used files req
  if ! k -n "$NS" get pvc "$pvc" >/dev/null 2>&1; then
    fail "PVC $pvc not found"
    return 1
  fi
  kw -n "$NS" delete pod "$pod" --ignore-not-found --wait=true >/dev/null
  kw_stdin -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  labels: {app.kubernetes.io/name: volume-migration-measure}
spec:
  restartPolicy: Never
  containers:
    - name: du
      image: $IMAGE
      command: ["sh", "-c", "echo USED_KB=\$(du -sk /data | cut -f1); echo FILES=\$(find /data -type f | wc -l)"]
      volumeMounts:
        - {name: data, mountPath: /data, readOnly: true}
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: $pvc, readOnly: true}
YAML
  [ "$DRY_RUN" = 1 ] && return 0
  local waited=0
  while :; do
    phase="$(k -n "$NS" get pod "$pod" -o 'jsonpath={.status.phase}' 2>/dev/null)"
    [ "$phase" = Succeeded ] && break
    if [ "$phase" = Failed ] || [ "$waited" -gt "$TIMEOUT" ]; then
      fail "measuring $pvc ($phase after ${waited}s)"
      kw -n "$NS" delete pod "$pod" --ignore-not-found --wait=false >/dev/null
      return 1
    fi
    sleep 5
    waited=$((waited + 5))
  done
  used="$(k -n "$NS" logs "$pod" | sed -n 's/^USED_KB=//p')"
  files="$(k -n "$NS" logs "$pod" | sed -n 's/^FILES=//p')"
  kw -n "$NS" delete pod "$pod" --ignore-not-found --wait=false >/dev/null
  case "$used" in '' | *[!0-9]*)
    fail "measuring $pvc: no usable size in the pod log"
    return 1
    ;;
  esac
  case "$files" in '' | *[!0-9]*)
    fail "measuring $pvc: no usable file count in the pod log"
    return 1
    ;;
  esac
  req="$(pvc_field "$pvc" '{.spec.resources.requests.storage}')"
  grep -v "^$pvc	" "$tmp" >"$tmp.new" || true
  mv "$tmp.new" "$tmp"
  printf '%s\t%s\t%s\t%s\n' "$pvc" "$((used * 1024))" "$files" "$req" >>"$tmp"
  pass "measured $pvc"
}

for u in "${units[@]}"; do
  load_volume "$u" || die "unknown unit: $u"
  for pvc in $V_PVCS; do measure_pvc "$pvc"; done
done

[ "$DRY_RUN" = 1 ] && exit 0
{
  echo "# pvc	used_bytes	files	request"
  sort "$tmp"
} >"$out"
rm -f "$tmp"

echo
printf '%-36s %14s %10s %10s %10s\n' PVC USED FILES REQUEST SUGGESTED
while IFS=$'\t' read -r pvc used files req; do
  [ -n "$pvc" ] || continue
  gib=$(((used * 2 + 1073741823) / 1073741824))
  [ "$gib" -ge 1 ] || gib=1
  printf '%-36s %14s %10s %10s %9sGi\n' "$pvc" "$used" "$files" "$req" "$gib"
done < <(grep -v '^#' "$out")
echo "SUGGESTED is twice the used bytes, at least 1Gi. It is a hint, not a rule."
echo "Saved: $out"
[ "$FAILED" = 0 ] && echo "PASS: measure" || {
  echo "FAIL: measure"
  exit 1
}
