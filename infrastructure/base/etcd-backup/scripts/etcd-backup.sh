#!/bin/sh
# Uploads /work/etcd-snapshot.db and the PKI to the restic repository `etcd`
# next to Velero's prefix in the Backblaze bucket, reads the copy back, then
# prunes. The file names are the ones `provision --restore` reads.
#
# Invariant: a snapshot carries the tag `etcd`, which every recovery guide
# selects with `--tag etcd`, only after both files read back from that exact
# snapshot are byte for byte equal to the originals. Until then it carries
# `etcd-pending`. `restic backup` can leave a snapshot behind even when it exits
# non-zero (3: some file unreadable), so an upload that failed or was killed
# never becomes `latest` for a restore; the next run forgets it.
set -eu
umask 077
cd /work

rc=0
restic cat config >/dev/null || rc=$?
case "$rc" in
  0) ;;
  10) restic init ;; # 10: the repository does not exist yet
  *) exit "$rc" ;;
esac
restic unlock # drops only stale locks, left by a killed run

# IDs of the pending snapshots. The listing is captured before awk reads it and
# its failure returned explicitly: a command substitution does not inherit
# `set -e`, and a pipe would hide the failure, so a failed `restic snapshots`
# would otherwise look like no snapshots.
pending_ids() {
  listing=$(restic snapshots --quiet --compact --host k8s-main --tag etcd-pending) || return 1
  printf '%s\n' "$listing" | awk 'length($1) == 8 && $1 ~ /^[0-9a-f]+$/ {print $1}'
}

# concurrencyPolicy is Forbid, so any pending snapshot is from a dead run.
# Forgotten by ID: with a tag filter, restic refuses to remove the last snapshot
# of a group, even with --unsafe-allow-remove-all.
stale=$(pending_ids)
if [ -n "$stale" ]; then
  # shellcheck disable=SC2086 # one argument per ID
  restic forget $stale
fi

rm -rf restore-check # the scratch restore of the snapshot check
tar -czf pki.tar.gz -C /host-kubernetes pki
restic backup --host k8s-main --tag etcd-pending etcd-snapshot.db pki.tar.gz

# The one pending snapshot is this run's. Verify and promote that ID, never
# `latest` or a tag, so no other copy can be promoted by this run.
id=$(pending_ids)
case "$id" in
  "" | *[!0-9a-f]*) echo "expected one snapshot of this run, found: $id" >&2; exit 1 ;;
  ????????) ;;
  *) echo "expected one snapshot of this run, found: $id" >&2; exit 1 ;;
esac

# Dumped to a file first: in a pipe, only cmp's status would count, and a dump
# that wrote matching bytes and then failed would pass.
for f in etcd-snapshot.db pki.tar.gz; do
  restic dump --host k8s-main "$id" "/$f" >"readback-$f"
  cmp "readback-$f" "$f"
  rm "readback-$f"
  echo "read back $f: identical"
done

restic tag --set etcd "$id"

restic forget --host k8s-main --tag etcd --group-by host,tags \
  --keep-within 7d --keep-daily 30 --prune
