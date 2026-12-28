#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2015,SC2155
# Shared helpers for the volume migration scripts in this directory.
# Sourced, never run. See README.md.

NS="${NS:-default}"
KUBECTL="${KUBECTL:-kubectl}"
# Set by --dry-run: every write prints the command instead of running it.
DRY_RUN="${DRY_RUN:-0}"
# Set by --yes: do not ask before a phase that changes the cluster.
ASSUME_YES="${ASSUME_YES:-0}"
STATE_DIR="${MIGRATE_STATE_DIR:-${HOME:-/tmp}/.local/state/home-ops-volume-migration}"
FAILED=0

# Repo root, so manifest paths work from any directory.
REPO_ROOT="${REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)}"

pass() { printf 'PASS: %s\n' "$*"; }
note() { printf 'INFO: %s\n' "$*"; }
skip() { printf 'SKIP: %s\n' "$*"; }
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  FAILED=1
}
die() {
  fail "$*"
  exit 1
}

# k runs kubectl for reads. kw is for anything that changes the cluster.
k() { "$KUBECTL" "$@"; }
kw() {
  if [ "$DRY_RUN" = 1 ]; then
    printf 'DRY-RUN: %s %s\n' "$KUBECTL" "$*" >&2
    return 0
  fi
  "$KUBECTL" "$@"
}
# kw_stdin is kw for a manifest on stdin: prints the manifest in a dry run.
kw_stdin() {
  if [ "$DRY_RUN" = 1 ]; then
    {
      printf 'DRY-RUN: %s %s <<EOF\n' "$KUBECTL" "$*"
      cat
      printf 'EOF\n'
    } >&2
    return 0
  fi
  "$KUBECTL" "$@"
}

# check "description" command args...  prints PASS or FAIL and records the result.
check() {
  local desc="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    pass "$desc"
  else
    fail "$desc"
    return 1
  fi
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing command: $1"
}

confirm() {
  [ "$ASSUME_YES" = 1 ] || [ "$DRY_RUN" = 1 ] && return 0
  printf '%s [y/N] ' "$1"
  local answer
  read -r answer
  [ "$answer" = y ] || [ "$answer" = yes ] || die "aborted"
}

# to_bytes 500Gi -> 536870912000. Accepts Ki Mi Gi Ti and plain numbers.
to_bytes() {
  local v="$1" n unit
  n="${v%%[A-Za-z]*}"
  unit="${v#"$n"}"
  case "$unit" in
    "") echo "$n" ;;
    Ki) echo $((n * 1024)) ;;
    Mi) echo $((n * 1024 * 1024)) ;;
    Gi) echo $((n * 1024 * 1024 * 1024)) ;;
    Ti) echo $((n * 1024 * 1024 * 1024 * 1024)) ;;
    *) return 1 ;;
  esac
}

# kind_doc FILE KIND NAME prints the document of that kind and name from a
# multi-document YAML file. pvc_doc FILE NAME is the PersistentVolumeClaim case.
kind_doc() {
  awk -v want="$3" -v wantkind="$2" '
    function flush() { if (kind == wantkind && name == want) printf "%s", doc; doc = ""; kind = ""; name = ""; inmeta = 0 }
    /^---[ \t]*$/ { flush(); next }
    { doc = doc $0 "\n" }
    /^kind:[ \t]*[A-Za-z]+[ \t]*$/ { kind = $2 }
    /^metadata:/ { inmeta = 1; next }
    inmeta && /^  name:[ \t]*/ { sub(/^  name:[ \t]*/, ""); gsub(/["\r]/, ""); name = $0; inmeta = 0 }
    /^[a-z]/ && !/^metadata:/ { inmeta = 0 }
    END { flush() }
  ' "$1"
}
pvc_doc() { kind_doc "$1" PersistentVolumeClaim "$2"; }

# doc_field DOC_TEXT key  - first scalar value of "key:" in the text (any indent).
doc_field() {
  printf '%s\n' "$1" | awk -v key="$2" '
    $1 == key ":" { $1 = ""; sub(/^ /, ""); gsub(/["\r]/, ""); print; exit }'
}

# doc_access_mode DOC_TEXT - first accessModes entry.
doc_access_mode() {
  printf '%s\n' "$1" | awk '/accessModes:/ { f = 1; next } f && /^[ \t]*-/ { sub(/^[ \t]*-[ \t]*/, ""); print; exit }'
}

# --- the Flux pause ----------------------------------------------------------

# The Kustomizations to suspend for the loaded unit. `default` applies all the others, and its next round
# removes a suspend that kubectl set on them, so it is part of every pause. It comes first both ways:
# suspended last it could undo the others in between, and resumed first it turns them on again by itself when
# the script dies before the rest.
flux_kustomizations() { echo "default $V_KUSTOMIZATION $V_EXTRA_KS"; }

patch_suspend() { # kind name true|false
  kw -n "$NS" patch "$1" "$2" --type merge -p "{\"spec\":{\"suspend\":$3}}" >/dev/null
}

suspend_flux() {
  local ks
  for ks in $(flux_kustomizations); do
    patch_suspend kustomization "$ks" true && pass "Flux Kustomization $ks suspended" || fail "could not suspend the Flux Kustomization $ks"
  done
}

# The request for a round goes in with the resume, in one patch: a round of `default` also removes an annotation
# that kubectl set, so a request that comes later can be gone before its controller reads it. The controller
# copies RECONCILE_TOKEN to status.lastHandledReconcileAt, which stays.
resume_flux() {
  local ks failed=0
  RECONCILE_TOKEN="$(date -u +%s)"
  for ks in $(flux_kustomizations); do
    kw -n "$NS" patch kustomization "$ks" --type merge \
      -p "{\"metadata\":{\"annotations\":{\"reconcile.fluxcd.io/requestedAt\":\"$RECONCILE_TOKEN\"}},\"spec\":{\"suspend\":false}}" >/dev/null || {
      fail "the Flux Kustomization $ks is still suspended. Resume it: kubectl patch kustomization $ks -n $NS --type merge -p '{\"spec\":{\"suspend\":false}}'"
      failed=1
    }
  done
  return $failed
}

# pause_held: did the pause survive? A round that was already running when the pause began can still undo it.
# Ask once the pods are gone: by then that round is over.
pause_held() {
  local x
  [ "$DRY_RUN" = 1 ] && return 0
  for x in $(flux_kustomizations); do
    [ "$(k -n "$NS" get kustomization "$x" -o 'jsonpath={.spec.suspend}' 2>/dev/null)" = true ] || return 1
  done
  [ -z "$V_HELMRELEASE" ] || [ "$(k -n "$NS" get helmrelease "$V_HELMRELEASE" -o 'jsonpath={.spec.suspend}' 2>/dev/null)" = true ] || return 1
  [ -z "$V_PAUSE" ] || [ "$(k -n "$NS" get "$V_PAUSE" -o 'jsonpath={.spec.paused}' 2>/dev/null)" = true ] || return 1
  for x in $V_STOP_FIRST $V_SCALE; do
    # A rollback of the database finds no StatefulSet: the swap deleted it.
    case "$(k -n "$NS" get "$x" -o 'jsonpath={.spec.replicas}' 2>/dev/null)" in 0 | "") ;; *) return 1 ;; esac
  done
}

# --- cluster lookups -------------------------------------------------------

pvc_field() { k -n "$NS" get pvc "$1" -o "jsonpath=$2" 2>/dev/null; }
pv_field() { k get pv "$1" -o "jsonpath=$2" 2>/dev/null; }

# pods_using PVC prints the names of live pods that mount the claim.
pods_using() {
  k -n "$NS" get pods --field-selector 'status.phase!=Succeeded,status.phase!=Failed' \
    -o 'jsonpath={range .items[*]}{.metadata.name}{"|"}{range .spec.volumes[*]}{.persistentVolumeClaim.claimName}{","}{end}{"\n"}{end}' 2>/dev/null |
    awk -F'|' -v want="$1" '{ n = split($2, a, ","); for (i = 1; i <= n; i++) if (a[i] == want) print $1 }'
}

wait_until() {
  # wait_until SECONDS description command args...
  local limit="$1" desc="$2" waited=0
  shift 2
  if [ "$DRY_RUN" = 1 ]; then
    return 0
  fi
  until "$@" >/dev/null 2>&1; do
    waited=$((waited + 5))
    if [ "$waited" -gt "$limit" ]; then
      fail "timed out after ${limit}s: $desc"
      return 1
    fi
    sleep 5
  done
  pass "$desc"
}

no_pods_using() { [ -z "$(pods_using "$1")" ]; }

state_file() { printf '%s/%s/%s.env' "$STATE_DIR" "$1" "$2"; }

in_list() { # item "space separated list"
  local x
  for x in $2; do [ "$x" = "$1" ] && return 0; done
  return 1
}
