#!/bin/sh
# Loads the home_guard table and keeps it loaded. Variables are for the tests.
rules=${RULES_FILE:-/rules/guard.nft}
host=${REGISTRY_HOST:-ghcr.io}
port=${REGISTRY_PORT:-443}
ready=${READY_FILE:-/run/guard/ready}

# The registry is what Flux pulls its artifact from. A guard that cut the node
# off from it would also cut off the fix, so the guard checks it itself. The
# check runs in the background and is waited for, because a trap does not run
# until a foreground command ends: a stop during the check would otherwise wait
# for it and could outlast the grace period with the rule loaded.
answers() {
  nc -z -w 5 "$host" "$port" &
  child=$!
  wait $child
}

# Succeeds when the table is gone, and says so when it could not delete it.
remove() {
  rm -f "$ready"
  nft list table ip home_guard >/dev/null 2>&1 || return 0
  nft delete table ip home_guard || { echo "could not remove the home_guard table" >&2; return 1; }
}

stop() {
  trap '' TERM INT
  [ -n "$child" ] && kill "$child" 2>/dev/null
  remove
  exit $?
}
trap stop TERM INT

if answers; then before=yes; else before=no; fi
if ! nft -f "$rules"; then
  remove
  echo "the rule file did not load" >&2
  exit 1
fi
if [ "$before" = yes ] && ! answers; then
  remove
  echo "$host:$port answered before the rule and not after: rule removed" >&2
  exit 1
fi
# Readiness and startup probes read this file: the pod is not ready before the
# rule is loaded and the registry has answered again.
mkdir -p "$(dirname "$ready")" && : >"$ready"
echo "rule loaded (registry answered before: $before)"

while :; do
  sleep 3600 &
  child=$!
  wait $child
done
