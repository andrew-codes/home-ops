#!/bin/sh
# Uploads /work/etcd-snapshot.db and the PKI to the restic repository `etcd`
# next to Velero's prefix in the Backblaze bucket, reads the copy back, then
# prunes. The file names are the ones `provision --restore` reads.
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

tar -czf pki.tar.gz -C /host-kubernetes pki
restic backup --host k8s-main --tag etcd etcd-snapshot.db pki.tar.gz

for f in etcd-snapshot.db pki.tar.gz; do
  restic dump --host k8s-main --tag etcd latest "/$f" | cmp - "$f"
  echo "read back $f: identical"
done

restic forget --host k8s-main --tag etcd --group-by host,tags \
  --keep-within 7d --keep-daily 30 --prune
