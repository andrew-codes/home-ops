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

# Succeeds when the table is gone. A failed lookup that does not say the table
# does not exist is a failure, not absence.
remove() {
  rm -f "$ready"
  listing=$(nft list table ip home_guard 2>&1) && {
    nft delete table ip home_guard || { echo "could not remove the home_guard table" >&2; return 1; }
    return 0
  }
  case $listing in
    *"No such file or directory"*) return 0 ;;
  esac
  echo "could not tell whether the home_guard table exists: $listing" >&2
  return 1
}

stop() {
  trap '' TERM INT
  [ -n "$child" ] && kill "$child" 2>/dev/null
  remove
  exit $?
}
trap stop TERM INT

# A marker from an earlier run of this container would make the pod look ready
# before this run has loaded anything. The emptyDir outlives the container.
rm -f "$ready" || exit 1

if answers; then before=yes; else before=no; fi
if ! nft -f "$rules"; then
  remove
  echo "the rule file did not load" >&2
  exit 1
fi
if answers; then after=yes; else after=no; fi
if [ "$before" = yes ] && [ "$after" = no ]; then
  remove
  echo "$host:$port answered before the rule and not after: rule removed" >&2
  exit 1
fi
# The marker means the rule is loaded and the rollback check is done. It does
# not mean the registry answers: it may have been down before the rule too.
if ! { mkdir -p "$(dirname "$ready")" && : >"$ready"; }; then
  remove
  echo "could not write the readiness marker $ready" >&2
  exit 1
fi
echo "rule loaded (registry answered before: $before, after: $after)"

while :; do
  sleep 3600 &
  child=$!
  wait $child
done
