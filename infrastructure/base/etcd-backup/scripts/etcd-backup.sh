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

# concurrencyPolicy is Forbid, so any pending snapshot is from a dead run.
# Forgotten by ID: with a tag filter, restic refuses to remove the last snapshot
# of a group, even with --unsafe-allow-remove-all.
stale=$(restic snapshots --quiet --compact --host k8s-main --tag etcd-pending |
  awk 'length($1) == 8 && $1 ~ /^[0-9a-f]+$/ {print $1}')
if [ -n "$stale" ]; then
  # shellcheck disable=SC2086 # one argument per ID
  restic forget $stale
fi

tar -czf pki.tar.gz -C /host-kubernetes pki
restic backup --host k8s-main --tag etcd-pending etcd-snapshot.db pki.tar.gz

# --tag etcd-pending selects only the snapshot made above.
for f in etcd-snapshot.db pki.tar.gz; do
  restic dump --host k8s-main --tag etcd-pending latest "/$f" | cmp - "$f"
  echo "read back $f: identical"
done

restic tag --host k8s-main --tag etcd-pending --set etcd

restic forget --host k8s-main --tag etcd --group-by host,tags \
  --keep-within 7d --keep-daily 30 --prune
