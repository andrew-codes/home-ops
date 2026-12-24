#!/bin/sh
# Takes the cluster setup grant out of authorized_keys unless its deadline file holds a time
# that has not passed yet. A missing, empty or unreadable deadline counts as passed, so a
# grant written without its deadline, or kept past it by a restart, is removed.
# Usage: pbs-cluster-grant-sweep.sh AUTHORIZED_KEYS DEADLINE_FILE MARKER
set -u
keys=$1
deadline_file=$2
marker=$3
now=$(date +%s)
if [ -r "$deadline_file" ]; then
  deadline=$(cat "$deadline_file")
  if [ "$deadline" -gt "$now" ] 2>/dev/null; then
    exit 0
  fi
fi
if [ -e "$keys" ]; then
  # Written back into the same file, so its owner and mode stay; sed -i differs between systems.
  kept=$(mktemp)
  grep -v -F -- "$marker" "$keys" > "$kept" || true
  cat "$kept" > "$keys"
  rm -f "$kept"
fi
rm -f "$deadline_file"
