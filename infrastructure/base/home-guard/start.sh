#!/bin/sh
# Loads the home_guard table and keeps it loaded. Variables are for the tests.
rules=${RULES_FILE:-/rules/guard.nft}
host=${REGISTRY_HOST:-ghcr.io}
port=${REGISTRY_PORT:-443}

# The registry is what Flux pulls its artifact from. A guard that cut the node
# off from it would also cut off the fix, so the guard checks it itself.
answers() { nc -z -w 5 "$host" "$port"; }
remove() { nft delete table ip home_guard 2>/dev/null; }

# nft's own error text names a bad rule; nothing here may flush the ruleset.
trap 'remove; exit 0' TERM INT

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
echo "rule loaded (registry answered before: $before)"

while :; do
  sleep 3600 &
  wait $!
done
