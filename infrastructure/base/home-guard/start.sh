#!/bin/sh
# Loads the home_guard table and keeps it loaded. Variables are for the tests.
rules=${RULES_FILE:-/rules/guard.nft}
host=${REGISTRY_HOST:-ghcr.io}
port=${REGISTRY_PORT:-443}
ready=${READY_FILE:-/dev/home-guard-ready}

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

# Succeeds when the table is gone. Declaring the table first makes the delete
# the same atomic step the rule file uses, so it works whether or not the table
# exists and a failure is a real one.
remove() {
  rm -f "$ready"
  nft -f - <<'N'
table ip home_guard
delete table ip home_guard
N
}

# Rolls back and says so only if the table is gone.
rollback() { # <reason>
  if remove; then echo "$1: rule removed" >&2; else echo "$1: rule could NOT be removed" >&2; fi
}

stop() {
  trap '' TERM INT
  [ -n "$child" ] && kill "$child" 2>/dev/null
  remove
  exit $?
}
trap stop TERM INT

# The marker is under /dev, which the runtime makes for each container, so a
# container the kubelet restarts never starts with its predecessor's marker.
rm -f "$ready" || exit 1

# A container killed without TERM leaves its table loaded. If the registry does
# not answer with such a table in place, the old rule may be the cause, so lift
# it once to learn whether the registry answers without it. Filtering is off
# for that one check; the rule file is loaded right after.
nft list table ip home_guard >/dev/null 2>&1 && retained=yes || retained=no
if answers; then before=yes; else before=no; fi
if [ "$before" = no ] && [ "$retained" = yes ]; then
  echo "registry did not answer with a table left by an earlier run: lifting it to check again" >&2
  remove || { echo "could not lift the retained table" >&2; exit 1; }
  if answers; then before=yes; else before=no; fi
fi
if ! nft -f "$rules"; then
  rollback "the rule file did not load"
  exit 1
fi
if answers; then after=yes; else after=no; fi
if [ "$before" = yes ] && [ "$after" = no ]; then
  rollback "$host:$port answered before the rule and not after"
  exit 1
fi
# The marker means the rule is loaded and the rollback check is done. It does
# not mean the registry answers: it may have been down before the rule too.
if ! { mkdir -p "$(dirname "$ready")" && : >"$ready"; }; then
  rollback "could not write the readiness marker $ready"
  exit 1
fi
echo "rule loaded (registry answered before: $before, after: $after)"

while :; do
  sleep 3600 &
  child=$!
  wait $child
done
