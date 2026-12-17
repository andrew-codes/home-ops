#!/usr/bin/env bash
# Flux must not start an app while portal-cutover.sh or migrate-volume.sh has it stopped, and must be on
# again when the script is done with it. Source: the pause step of "If an app has an empty volume" in
# resources/k8s/README.md, which every way to stop an app follows.
#
#   infrastructure/base/truenas-csi/migration/tests/flux-pause.test.sh
#
# Runs the real scripts against a kubectl that keeps the state of every unit in files and lets Flux finish a
# full round after every single call. A round only ever undoes a pause, so no slower Flux can undo more.
# Touches no cluster. Needs bash and awk. Prints PASS or FAIL per case, exits 1 on any FAIL.
set -uo pipefail
TESTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIG="$(cd "$TESTS/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
bad=0
pass_case() { echo "PASS: $1"; }
fail_case() {
  echo "FAIL: $1"
  shift
  printf '%s\n' "$@" | sed 's/^/    /' | head -15
  bad=1
}

# shellcheck source=../volumes.sh
. "$MIG/volumes.sh"

mkdir -p "$WORK/bin"
printf '#!/bin/sh\nexit 0\n' >"$WORK/bin/sleep"
cat >"$WORK/bin/kubectl" <<'STUB'
#!/usr/bin/env bash
# One file per object in $SIM. rows: kustomization helmrelease operator-resource workload pvcs (- for none).
cd "$SIM" || exit 70
get() {
  v=""
  [ ! -f "$1" ] || read -r v <"$1" || true
}
get calls
n=$((v + 1))
echo "$n" >calls
args="$*"
starting() { [ -f started ] || echo "$n" >started; }

case "$args" in
  *"patch kustomization "* | *"patch helmrelease "*)
    f="${args#*patch }"
    f="${f%% --type*}"
    f="flux/${f// /_}"
    case "$args" in
      *'"suspend":true'*) echo off >"$f" ;;
      *'"suspend":false'*)
        starting
        echo on >"$f"
        token="${args#*requestedAt\":\"}"
        [ "$token" = "$args" ] || echo "${token%%\"*}" >"asked/${f#flux/}"
        ;;
    esac
    ;;
  *'"paused":true'*)
    f="${args%% --type*}"
    echo off >"flux/operator_${f##*/}"
    ;;
  *'"paused":false'*)
    starting
    f="${args%% --type*}"
    echo on >"flux/operator_${f##*/}"
    ;;
  *" scale "*)
    w="${args#* scale }"
    w="${w%% *}"
    w="${w##*/}"
    if [ "${args##*=}" = 0 ]; then
      : >"stopped/$w"
      rm -f started
    else
      starting
    fi
    echo "${args##*=}" >"replicas/$w"
    ;;
  *" annotate "*requestedAt=*)
    a="${args#* annotate }"
    a="${a%% --*}"
    token="${args#*requestedAt=}"
    echo "${token%% *}" >"asked/${a// /_}"
    ;;
  *" delete pvc "*)
    p="${args#* delete pvc }"
    p="${p%% *}"
    # A PVC stays until no pod uses it, and the pod of a finished Job counts.
    for f in job/migrate-*-"$p"; do [ ! -f "$f" ] || exit 1; done
    rm -f "class/$p"
    ;;
  *" delete job "*)
    p="${args#* delete job }"
    for f in ${p%% --*}; do rm -f "job/$f"; done
    ;;
  *" apply -f -"*)
    doc="$(cat)"
    name="$(awk '/^  name:/ { print $2; exit }' <<<"$doc")"
    case "$doc" in
      *"kind: Job"*) : >"job/$name" ;;
      *"kind: PersistentVolumeClaim"*) awk '/storageClassName:|volumeName:/ { printf "%s ", $2 }' <<<"$doc" >"class/$name" ;;
    esac
    ;;
  *"get sc "*) echo csi.truenas.io ;;
  *"get volumeattachment"*)
    for f in attached/*; do
      [ -f "$f" ] || continue
      get "$f"
      echo "va-${f#*/}|pv-${f#*/}|k8s-main|csi.truenas.io|$v|true"
    done
    ;;
  *"get pods "*"app=home-assistant"*)
    get replicas/home-assistant
    [ "$v" = 0 ] || echo pod/home-assistant
    ;;
  *"get pods "*)
    while read -r _ _ _ w pvcs; do
      get "replicas/$w"
      [ "$v" = 0 ] || echo "$w-pod|$pvcs,"
    done <rows
    ;;
  *"get pod "*phase*) echo Succeeded ;;
  *"get pvc "*storageClassName*)
    p="${args#*get pvc }"
    get "class/${p%% *}"
    echo "${v%% *}"
    ;;
  *"get pvc "*volumeName*)
    p="${args#*get pvc }"
    get "class/${p%% *}"
    case "$v" in *home-assistant-config-truenas*) echo home-assistant-config-truenas ;; *) echo "pv-${p%% *}" ;; esac
    ;;
  *"get pvc "*storage*) echo 1Gi ;;
  *"get pvc "*accessModes*) echo ReadWriteMany ;;
  *"get pv "*ReclaimPolicy*) echo Retain ;;
  *"get pv "*nfs.server*) echo server ;;
  *"get pv "*nfs.path*) echo /path ;;
  *"get job "*succeeded*)
    p="${args#*get job }"
    [ ! -f "job/${p%% *}" ] || echo 1
    ;;
  *"get "*lastHandledReconcileAt*)
    a="${args#*get }"
    a="${a%% -o*}"
    get "asked/${a// /_}"
    echo "$v"
    ;;
  *"get kustomization "*Ready*status*)
    ks="${args#*get kustomization }"
    ready="${SIM_READY:-True}"
    while read -r name _ _ _ pvcs; do
      [ "$name" = "${ks%% *}" ] || continue
      for p in ${pvcs//,/ }; do
        # Flux removes a volumeName that git does not have, and the API server refuses that on a bound PVC.
        get "class/$p"
        case "$v" in *" pv-"*) ready=False ;; esac
      done
    done <rows
    echo "$ready"
    ;;
  *"get "*Ready*status*) echo True ;;
  *"get kustomization "*suspend*)
    a="${args#*get kustomization }"
    get "flux/kustomization_${a%% *}"
    [ "$v" = on ] || echo true
    ;;
  *"get "*strategy*) echo Recreate ;;
  *"get "*.spec.replicas*)
    a="${args#*get }"
    a="${a%% *}"
    get "replicas/${a##*/}"
    echo "$v"
    ;;
  *" exec "*) printf '1\n2\n3\n' ;;
esac

# start WORKLOAD: what a round does to a workload that is down. Flux starts it when git sets its replicas, and
# leaves it down when git does not, so SIM_ROUND_STARTS=0 is the worst case for a script that stops half-way.
start() {
  get "replicas/$1"
  [ "$v" = 0 ] && [ "${SIM_ROUND_STARTS:-1}" = 1 ] || return 0
  [ -f started ] || [ ! -f "stopped/$1" ] || echo "call $n ($args): a round started $1" >>undone
  echo 1 >"replicas/$1"
}
get flux/kustomization_default
parent="$v"
# A round that began before the parent was suspended, and is still running.
if [ "$n" -le "${SIM_ROUND_RUNNING_UNTIL:-0}" ]; then parent=on; fi
while read -r ks hr op w pvcs; do
  if [ "$parent" = on ]; then
    get "flux/kustomization_$ks"
    [ "$v" != off ] || [ -f started ] || echo "call $n ($args): a round resumed $ks" >>resumed
    echo on >"flux/kustomization_$ks"
  fi
  get "flux/kustomization_$ks"
  if [ "$v" = on ]; then
    [ "$hr" = - ] || echo on >"flux/helmrelease_$hr"
    [ "$op" = - ] || echo on >"flux/operator_$op"
    [ "$hr$op" != -- ] || start "$w"
  fi
  if [ "$hr" != - ]; then
    get "flux/helmrelease_$hr"
    [ "$v" != on ] || start "$w"
  fi
  if [ "$op" != - ]; then
    get "flux/operator_$op"
    [ "$v" != on ] || start "$w"
  fi
  # A volume is attached while its workload runs, and a new attachment uses the new portal.
  get "replicas/$w"
  for f in ${pvcs//,/ }; do
    if [ "$v" = 0 ]; then rm -f "attached/$f"; elif [ ! -f "attached/$f" ]; then echo new:3260 >"attached/$f"; fi
  done
done <rows

# Ctrl-C, or a terminal that closes, reaches the script and the kubectl it waits for. Someone who presses
# Ctrl-C once presses it again, so every call from SIM_SIGNAL_AT on gets the signal.
if [ "$n" -ge "${SIM_SIGNAL_AT:-999999}" ]; then kill "-$SIM_SIGNAL" 0; fi
exit 0
STUB
chmod +x "$WORK/bin/"*

# The rows of every unit, so a round of one app also does what it does to the others.
: >"$WORK/rows"
for u in "${VOLUME_ORDER[@]}"; do
  load_volume "$u"
  for w in $V_SCALE; do
    grep -q " ${w#*/} " "$WORK/rows" && continue
    op="${V_PAUSE##*/}"
    echo "$V_KUSTOMIZATION ${V_HELMRELEASE:--} ${op:--} ${w#*/} ${V_PVCS// /,}" >>"$WORK/rows"
  done
done

export SIM="$WORK/sim"
new_cluster() { # every app up with 1 replica, every volume on the old class and the old portal, Flux on
  rm -rf "$SIM" "$WORK/state"
  mkdir -p "$SIM"/{flux,replicas,stopped,asked,class,job,attached} "$WORK/state/portal-cutover"
  echo ok >"$WORK/state/portal-cutover/canary.ok"
  cp "$WORK/rows" "$SIM/rows"
  echo on >"$SIM/flux/kustomization_default"
  local ks hr op w pvcs p
  while read -r ks hr op w pvcs; do
    echo on >"$SIM/flux/kustomization_$ks"
    [ "$hr" = - ] || echo on >"$SIM/flux/helmrelease_$hr"
    [ "$op" = - ] || echo on >"$SIM/flux/operator_$op"
    echo 1 >"$SIM/replicas/$w"
    for p in ${pvcs//,/ }; do
      echo "nfs " >"$SIM/class/$p"
      echo old:3260 >"$SIM/attached/$p"
    done
  done <"$WORK/rows"
}

# run SCRIPT ARGS... in a process group of its own, as a terminal does, so an interrupt stays inside it.
run() {
  local script="$1" rc
  shift
  set -m
  PATH="$WORK/bin:$PATH" KUBECTL="$WORK/bin/kubectl" MIGRATE_STATE_DIR="$WORK/state" STORAGE_LINKS_CABLED=confirmed \
    STORAGE_PORTAL=new:3260 OLD_PORTAL=old:3260 "$MIG/$script" "$@" --yes >"$WORK/out" 2>&1 </dev/null &
  wait $!
  rc=$?
  set +m
  return $rc
}

# names FOLDER VALUE: the files in the folder that hold the value.
names() {
  local f v
  for f in "$SIM/$1"/*; do
    read -r v <"$f"
    [ "$v" != "$2" ] || printf '%s ' "${f##*/}"
  done
}
flux_off() { names flux off; }
apps_down() { names replicas 0; }
undone() { cat "$SIM/undone" 2>/dev/null; }
all_on() { [ -z "$(flux_off)$(apps_down)" ]; }

# --- nothing starts an app that a script has stopped ------------------------------------------------------

for u in "${VOLUME_ORDER[@]}"; do
  load_volume "$u"
  down="$(for w in $V_STOP_FIRST $V_SCALE; do echo "${w#*/}"; done | sort | tr '\n' ' ')"

  if [ "$u" != "$STAYS_ON_NFS" ]; then
    new_cluster
    run portal-cutover.sh recycle "$u"
    rc=$?
    if [ $rc = 0 ] && [ -z "$(undone)" ] && all_on; then
      pass_case "$u: nothing starts the app during a recycle, and Flux is on again after it"
    else
      fail_case "$u: recycle (exit $rc)" "$(undone)" "still off: $(flux_off)" "still down: $(apps_down)" "$(tail -5 "$WORK/out")"
    fi
  fi

  new_cluster
  rc=0
  for phase in quiesce protect swap copy verify; do
    run migrate-volume.sh "$u" "$phase"
    rc=$?
    [ $rc = 0 ] || break
  done
  if [ $rc = 0 ] && [ -z "$(undone)" ] && [ "$(apps_down)" = "$down" ]; then
    pass_case "$u: the app stays down from quiesce to verify"
  else
    fail_case "$u: quiesce to verify (phase $phase, exit $rc)" "$(undone)" "down: $(apps_down)" "want: $down" "$(tail -5 "$WORK/out")"
  fi
  run migrate-volume.sh "$u" rollback
  rc=$?
  if [ $rc = 0 ] && [ -z "$(undone)" ] && [ "$(apps_down)" = "$down" ]; then
    pass_case "$u: the app stays down through a rollback"
  else
    fail_case "$u: rollback (exit $rc)" "$(undone)" "down: $(apps_down)" "want: $down" "$(tail -5 "$WORK/out")"
  fi
  run migrate-volume.sh "$u" resume
  rc=$?
  if [ $rc = 0 ] && [ -z "$(flux_off)" ]; then
    pass_case "$u: resume turns Flux on again after the rollback"
  else
    fail_case "$u: resume (exit $rc)" "still off: $(flux_off)" "$(tail -5 "$WORK/out")"
  fi
done

# --- a round of the parent does not hide that Flux cannot apply ------------------------------------------------

# It removes the annotations that kubectl set, the request for a round among them. The stub answers as if it had.
new_cluster
run migrate-volume.sh homebox-data quiesce
SIM_READY=False run migrate-volume.sh homebox-data resume
rc=$?
if [ $rc != 0 ] && grep -q 'FAIL: kustomization homebox is not Ready. Flux says' "$WORK/out"; then
  pass_case "resume says at once that Flux cannot apply, and does not wait for the time-out"
else
  fail_case "resume with a Kustomization that cannot get Ready (exit $rc)" "$(tail -5 "$WORK/out")"
fi

# --- however a recycle ends, the app and Flux are on again --------------------------------------------------

# One unit of each shape: plain, HelmRelease, operator, two Kustomizations.
for case in remodel-gallery-captures/INT grafana/INT victoria-logs-data/INT home-assistant-postgres/INT home-assistant-postgres/HUP; do
  u="${case%/*}" at=0 left=""
  while :; do
    at=$((at + 1))
    new_cluster
    SIM_SIGNAL_AT=$at SIM_SIGNAL="${case#*/}" SIM_ROUND_STARTS=0 run portal-cutover.sh recycle "$u"
    read -r calls <"$SIM/calls"
    [ "$calls" -ge "$at" ] || break
    all_on || left="$left
signal at call $at: still off: $(flux_off)still down: $(apps_down)"
  done
  if [ -z "$left" ] && [ "$at" -gt 10 ]; then
    pass_case "$u: a SIG${case#*/} from any of the $((at - 1)) calls of a recycle on leaves nothing paused"
  else
    fail_case "$u: a SIG${case#*/} during a recycle leaves something paused" "$left"
  fi
done

# --- a round that is already running when the pause begins ----------------------------------------------------

# It ends after the app's own Kustomization is suspended, and resumes it. When git does not set the replicas, as
# for homebox, that round does not start the app, so a script that only waits for the pods does not notice.
for case in remodel-gallery-captures/1 homebox-data/0; do
  for script in "migrate-volume.sh ${case%/*} quiesce" "portal-cutover.sh recycle ${case%/*}"; do
    new_cluster
    # shellcheck disable=SC2086
    run $script
    read -r calls <"$SIM/calls"
    refused=0 missed=""
    for at in $(seq 1 "$calls"); do
      new_cluster
      # shellcheck disable=SC2086
      SIM_ROUND_RUNNING_UNTIL=$at SIM_ROUND_STARTS="${case#*/}" run $script
      rc=$?
      [ -s "$SIM/resumed" ] || continue
      if [ $rc = 0 ]; then missed="$missed
round running until call $at: $(cat "$SIM/resumed")"; else refused=$((refused + 1)); fi
    done
    if [ -z "$missed" ] && [ $refused -gt 0 ]; then
      pass_case "$script: refuses to go on when a running round undid the pause ($refused of $calls cases)"
    else
      fail_case "$script: says PASS although a running round undid the pause" "$missed"
    fi
  done
done

echo
if [ "$bad" = 0 ]; then echo "PASS: Flux pause tests"; else
  echo "FAIL: Flux pause tests"
  exit 1
fi
