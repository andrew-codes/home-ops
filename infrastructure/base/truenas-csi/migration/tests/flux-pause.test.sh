#!/usr/bin/env bash
# Flux must not start an app while portal-cutover.sh or migrate-volume.sh has it stopped, and must be on
# again when the script is done with it. Source: the pause step of "If an app has an empty volume" in
# resources/k8s/README.md, which every way to stop an app follows.
#
#   infrastructure/base/truenas-csi/migration/tests/flux-pause.test.sh
#
# Runs the real scripts against a kubectl that keeps the state of every unit in files and lets Flux finish a
# full round after every single call. That is the fastest Flux. The slowest is a round that was already running
# when the pause began, and ends with the last pod of the app: it has cases of its own below.
# Touches no cluster. Needs bash, awk and perl. Prints PASS or FAIL per case, exits 1 on any FAIL.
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
# No test waits. The driver attaches a volume some time after its attachment is there, and only then writes the
# portal, the new one. So a script that does not wait for that finds an attachment without a portal.
cat >"$WORK/bin/sleep" <<'STUB'
#!/bin/sh
for f in "$SIM"/attached/*; do
  [ ! -f "$f" ] || [ -s "$f" ] || echo new:3260 >"$f"
done
STUB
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
# A round that was already running applies once, at this call, and the pods of a stopped app stay as long.
late="${SIM_LATE_ROUND_AT:-0}"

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
    rm -f "class/$p" "volume/$p"
    ;;
  *"patch pv "*claimRef*)
    pv="${args#*patch pv }"
    pv="${pv%% *}"
    p="${args##*\"name\":\"}"
    p="${p%%\"*}"
    # This claimRef has no UID, so a PVC that is bound to the PV no longer matches it.
    get "volume/$p"
    if [ "$v" = "$pv" ]; then : >"lost/$p"; else echo "$pv" >"claim/$p"; fi
    ;;
  *" wait pvc/"*)
    p="${args#* wait pvc/}"
    [ ! -f "lost/${p%% *}" ] || exit 1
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
      *"kind: PersistentVolumeClaim"*)
        awk '/storageClassName:|volumeName:/ { printf "%s ", $2 }' <<<"$doc" >"class/$name"
        if [ ! -f "volume/$name" ]; then
          get "claim/$name"
          awk -v pv="${v:-new-$name}" '/volumeName:/ { pv = $2 } END { print pv }' <<<"$doc" >"volume/$name"
        fi
        ;;
    esac
    ;;
  *"get sc "*) echo csi.truenas.io ;;
  *"get volumeattachment"*)
    for f in attached/*; do
      [ -f "$f" ] || continue
      get "$f"
      echo "va-${f#*/}|pv-${f#*/}|k8s-main|csi.truenas.io|$v|$([ -n "$v" ] && echo true || echo false)"
    done
    ;;
  # It waits for the pods, and a pod only runs once its volumes are attached.
  *" rollout status "*) sleep 1 ;;
  *"get pods "*"app=home-assistant"*)
    get replicas/home-assistant
    [ "$v" = 0 ] || echo pod/home-assistant
    ;;
  *"get pods "*)
    while read -r _ _ _ w pvcs; do
      get "replicas/$w"
      if [ "$v" != 0 ] || { [ "$n" -le "$late" ] && [ -f "stopped/$w" ]; }; then
        echo "$w-pod|$pvcs,"
      elif [ ! -f pods_gone ]; then
        echo "$n" >pods_gone
      fi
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
    get "volume/${p%% *}"
    echo "$v"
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
  *"get kustomization "*spec.suspend* | *"get helmrelease "*spec.suspend*)
    a="${args#*get }"
    a="${a%% -o*}"
    get "flux/${a// /_}"
    [ "$v" = on ] || echo true
    ;;
  *"get "*spec.paused*)
    a="${args#*get }"
    a="${a%% *}"
    get "flux/operator_${a##*/}"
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
# resume OBJECT: what a round does to an object that git has and that is paused.
resume() {
  get "flux/$1"
  [ "$v" != off ] || [ -f started ] || echo "call $n ($args): a round resumed $1" >>resumed
  echo on >"flux/$1"
}
get flux/kustomization_default
parent="$v"
[ "$n/${SIM_LATE_ROUND_OF:-}" != "$late/default" ] || parent=on
while read -r ks hr op w pvcs; do
  [ "$parent" != on ] || resume "kustomization_$ks"
  get "flux/kustomization_$ks"
  [ "$n/${SIM_LATE_ROUND_OF:-}" != "$late/$ks" ] || v=on
  if [ "$v" = on ]; then
    [ "$hr" = - ] || resume "helmrelease_$hr"
    [ "$op" = - ] || resume "operator_$op"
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
  # A volume has an attachment while its workload runs. A new one has no portal yet: see sleep.
  get "replicas/$w"
  for f in ${pvcs//,/ }; do
    if [ "$v" = 0 ]; then rm -f "attached/$f"; elif [ ! -f "attached/$f" ]; then : >"attached/$f"; fi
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
for u in "${VOLUME_ORDER[@]}" "${MADE_ON_ISCSI[@]}"; do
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
  mkdir -p "$SIM"/{flux,replicas,stopped,asked,class,volume,claim,lost,job,attached} "$WORK/state/portal-cutover"
  echo ok >"$WORK/state/portal-cutover/canary.ok"
  cp "$WORK/rows" "$SIM/rows"
  echo on >"$SIM/flux/kustomization_default"
  local ks hr op w pvcs p u
  while read -r ks hr op w pvcs; do
    echo on >"$SIM/flux/kustomization_$ks"
    [ "$hr" = - ] || echo on >"$SIM/flux/helmrelease_$hr"
    [ "$op" = - ] || echo on >"$SIM/flux/operator_$op"
    echo 1 >"$SIM/replicas/$w"
    for p in ${pvcs//,/ }; do
      echo "nfs " >"$SIM/class/$p"
      echo "pv-$p" >"$SIM/volume/$p"
      echo old:3260 >"$SIM/attached/$p"
    done
  done <"$WORK/rows"
  # A unit with no workload keeps its bound claims. They are detached, as the attach-detach controller leaves
  # a volume no pod uses, so recycle must skip them and not wait for a reattach.
  # In a subshell: load_volume sets V_PVCS for every unit, and the cases read it for the unit they test.
  (
    for u in "${VOLUME_ORDER[@]}" "${MADE_ON_ISCSI[@]}"; do
      load_volume "$u"
      for p in $V_PVCS; do
        [ -f "$SIM/class/$p" ] && continue
        echo "nfs " >"$SIM/class/$p"
        echo "pv-$p" >"$SIM/volume/$p"
      done
    done
  )
}

# run SCRIPT ARGS... in a process group of its own, as a terminal does, so an interrupt stays inside it.
# READER=tee pipes the output through tee, which an interrupt stops too.
run() {
  local script="$1" rc
  shift
# A background job, or one started by nohup, begins with SIGINT or SIGHUP ignored, and bash cannot trap a signal
  # ignored at entry. perl resets them to the default before the script starts, however the test was launched.
  local cmd=(env "PATH=$WORK/bin:$PATH" "KUBECTL=$WORK/bin/kubectl" "MIGRATE_STATE_DIR=$WORK/state" STORAGE_LINKS_CABLED=confirmed
    STORAGE_PORTAL=new:3260 OLD_PORTAL=old:3260
    perl -e '$SIG{INT} = $SIG{HUP} = $SIG{TERM} = "DEFAULT"; exec @ARGV or die "exec: $!"' -- "$MIG/$script" "$@" --yes)
  set -m
  if [ "${READER:-}" = tee ]; then
    "${cmd[@]}" 2>&1 </dev/null | tee "$WORK/out" >/dev/null &
  else
    "${cmd[@]}" >"$WORK/out" 2>&1 </dev/null &
  fi
  wait %%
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
not_on_old_volume() { # of the loaded unit
  local p pv
  for p in $V_PVCS; do
    pv=""
    [ ! -f "$SIM/volume/$p" ] || read -r pv <"$SIM/volume/$p"
    [ "$pv" = "pv-$p" ] && [ ! -f "$SIM/lost/$p" ] || printf '%s ' "$p"
  done
}

# --- nothing starts an app that a script has stopped ------------------------------------------------------

for u in "${VOLUME_ORDER[@]}" "${MADE_ON_ISCSI[@]}"; do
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

  [[ " ${MADE_ON_ISCSI[*]} " != *" $u "* ]] || continue # migrate-volume.sh refuses it: migration.test.sh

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
  for time in first second; do
    run migrate-volume.sh "$u" rollback
    rc=$?
    if [ $rc = 0 ] && [ -z "$(undone)" ] && [ "$(apps_down)" = "$down" ] && [ -z "$(not_on_old_volume)" ]; then
      pass_case "$u: after a $time rollback the app is still down, and bound to its old volume"
    else
      fail_case "$u: $time rollback (exit $rc)" "$(undone)" "down: $(apps_down)" "want: $down" \
        "not on the old volume: $(not_on_old_volume)" "$(tail -5 "$WORK/out")"
    fi
  done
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

# One unit of each shape: plain, HelmRelease, operator, two Kustomizations. Then a terminal that closes, and an
# interrupt that also stops the program that reads the output.
for case in remodel-gallery-captures/INT grafana/INT victoria-logs-data/INT home-assistant-postgres/INT \
  home-assistant-postgres/HUP remodel-gallery-captures/INT/tee; do
  IFS=/ read -r u signal reader <<<"$case"
  at=0 left="" how=", and says FAIL"
  [ -z "$reader" ] || how=", with the output piped to $reader"
  while :; do
    at=$((at + 1))
    new_cluster
    READER=$reader SIM_SIGNAL_AT=$at SIM_SIGNAL="$signal" SIM_ROUND_STARTS=0 run portal-cutover.sh recycle "$u"
    rc=$?
    read -r calls <"$SIM/calls"
    [ "$calls" -ge "$at" ] || break
    all_on || left="$left
signal at call $at: still off: $(flux_off)still down: $(apps_down)"
    last="$(tail -1 "$WORK/out")"
    [[ $reader = tee || ($rc = 1 && $last = FAIL:*) ]] || left="$left
signal at call $at: exit $rc, last line: $last"
  done
  if [ -z "$left" ] && [ "$at" -gt 10 ]; then
    pass_case "$u: a SIG$signal from any of the $((at - 1)) calls of a recycle on leaves nothing paused$how"
  else
    fail_case "$u: a SIG$signal during a recycle${reader:+, with the output piped to $reader}" "$left"
  fi
done

# --- a round that is already running when the pause begins ----------------------------------------------------

# It ends after the pause, and undoes it: a round of `default` resumes the app's own Kustomization, and a round
# of that one resumes the HelmRelease or the operator. When git does not set the replicas, as for homebox, the
# app stays down, so a script that only waits for the pods does not notice.
for case in remodel-gallery-captures/default/1 homebox-data/default/0 grafana/own/0 victoria-logs-data/own/0; do
  IFS=/ read -r u round starts <<<"$case"
  load_volume "$u"
  [ "$round" = default ] || round="$V_KUSTOMIZATION"
  for script in "portal-cutover.sh recycle $u" "migrate-volume.sh $u rollback"; do
    new_cluster
    if [ "${script##* }" = rollback ]; then
      for phase in quiesce protect swap resume; do run migrate-volume.sh "$u" $phase; done
      rm -f "$SIM"/{calls,started,pods_gone,resumed} "$SIM"/stopped/*
    fi
    rm -rf "$WORK/before"
    mkdir "$WORK/before"
    cp -r "$SIM" "$WORK/state" "$WORK/before"
    # shellcheck disable=SC2086
    run $script
    # A round can end no later than the last pod, so once the script has seen the pods gone nothing new happens.
    read -r to <"$SIM/calls"
    [ ! -f "$SIM/pods_gone" ] || read -r to <"$SIM/pods_gone"
    refused=0 missed=""
    for at in $(seq 1 $((to + 3))); do
      rm -rf "$SIM" "$WORK/state"
      cp -r "$WORK/before/." "$WORK"
      # shellcheck disable=SC2086
      SIM_LATE_ROUND_AT=$at SIM_LATE_ROUND_OF="$round" SIM_ROUND_STARTS="$starts" run $script
      rc=$?
      [ -s "$SIM/resumed" ] || continue
      if [ $rc = 0 ]; then missed="$missed
$(head -1 "$SIM/resumed")"; else refused=$((refused + 1)); fi
    done
    if [ -z "$missed" ] && [ $refused -gt 0 ]; then
      pass_case "$script: refuses to go on when a running round of $round undid the pause ($refused of $((to + 3)) cases)"
    else
      fail_case "$script: says PASS although a running round of $round undid the pause" "$missed"
    fi
  done
done

echo
if [ "$bad" = 0 ]; then echo "PASS: Flux pause tests"; else
  echo "FAIL: Flux pause tests"
  exit 1
fi
