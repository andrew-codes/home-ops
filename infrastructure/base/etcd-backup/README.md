# etcd backup

The CronJob `etcd-backup` in the `velero` namespace saves an etcd snapshot and `/etc/kubernetes/pki` every 6 hours (`15 */6 * * *` UTC, away from the database dump at 03:30, Velero at 04:30 and the VM backup at 02:00) and uploads them, encrypted, to Velero's Backblaze bucket. It exists because the recovery steps in [`resources/k8s`](../../../resources/k8s/README.md#before-save-state-container-still-running) (`provision --restore` and "If a restore does not take") need the files `etcd-snapshot.db` and `pki.tar.gz`, and only the by-hand `yarn nx run resource-k8s:backup` made them. The nightly VM backup of `k8s-main` also holds etcd, but it is up to a day old and needs Proxmox and the backup server to read.

Flux applies it through the Kustomization `etcd-backup` in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml), which waits for `velero`. It adds no secret: it reads the Secrets `velero` and `velero-repo-credentials` that Velero already uses.

## What a run does

1. The init container `snapshot` runs `etcdctl snapshot save` against `https://127.0.0.1:2379` with the etcd `healthcheck-client` certificate. The pod uses the node's network (`hostNetwork`) and runs on the control-plane node, like the by-hand backup.
2. The init container `check` runs `etcdutl snapshot status`, and `restore-check` restores the snapshot into a scratch directory with `etcdutl snapshot restore`. `status` accepts a snapshot with a damaged byte, and `restore` is the check that fails on it, with the same checksum the restore playbook checks. An unreadable or damaged snapshot stops the run before any upload. The scratch copy is about the size of the database plus a 64 MB WAL file, in the `emptyDir`, and the upload script deletes it.
3. The container `upload` ([`scripts/etcd-backup.sh`](scripts/etcd-backup.sh)) archives the PKI as `pki.tar.gz`, uploads both files with restic as one snapshot tagged `etcd-pending`, reads each back from that snapshot with `restic dump` and compares it byte for byte with `cmp`, and only then retags it `etcd`. Then it prunes. A snapshot left `etcd-pending` by a failed or killed run is never selected for a restore, and the next run forgets it.

Retention (verified copies only): every copy for 7 days, then one a day for 30 days, about 51 copies. The database file is about 59 MB, so that is about 3 GB before compression. A snapshot uploads at most about that much, and 4 a day about 240 MB. The prune after each run can download and re-upload older packs to repack them, so the total traffic can be higher than the snapshots alone.

The restic repository is `etcd/` in the bucket. Velero's data is under `k8s/`.

## Security

The snapshot holds every Secret in the cluster, and the PKI holds the CA private keys, so the CronJob never lets either leave the node unencrypted. A by-hand backup or download leaves plain copies on your computer. The files live in an `emptyDir` that goes with the pod, and restic encrypts them before they leave it.

- The pod runs as root, because the etcd client key and the PKI are readable by root only. It mounts `/etc/kubernetes/pki` read-only from the node. The `velero` namespace already allows privileged pods.
- It has no Kubernetes API token (`automountServiceAccountToken: false`).
- It uses Velero's bucket key and `repository-password`, so anyone who takes over the cluster can delete the bucket's copies. The [Velero README](../velero/README.md#etcd-backup) says what stays outside the cluster.
- The Velero README says never to reuse a repository password. Sharing it here is deliberate, because both repositories sit behind the same bucket key. If `repository-password` changes, run `restic key passwd` on this repository too, or its copies cannot be read.

## Images

`registry.k8s.io/etcd` must carry `etcdutl`, which ships from 3.5.24 on, and should be the version kubeadm pins for the cluster. **Update the tag with the Kubernetes version** (`kubeadm config images list --kubernetes-version <version>`, see [`resources/k8s/AGENTS.md`](../../../resources/k8s/AGENTS.md)). A newer client tool also reads an older server's snapshot, and the 3.5.24 tools saved a snapshot from a 3.6.5 server in the lab, but keep them in step.

## Alerts

`EtcdBackupStale` (no success for 13 hours, two missed runs) and `EtcdBackupMissing` (no success recorded for 7 hours) in [`etcd-backup-vmrules.yaml`](../../../deployments/production/alerting/etcd-backup-vmrules.yaml).

## Download the newest copy

Needs [restic](https://restic.net) 0.17 or newer, the 1Password CLI and access to the items `velero` and `velero-repo-credentials`. The values go from `op` into environment variables and never to the screen, a file or the shell history. The copy lands in a new private folder, and replaces the pair you have only after both files check out, so a failed download leaves the old pair as it was. Only copies that read back identical are tagged `etcd`, so `latest --tag etcd` is always one of those.

Run it from the repository root. It runs in a subshell that stops at the first failure, so a missing folder stops it before anything is written, and the credentials go when it ends.

```sh
(
  set -eu
  umask 077
  cd resources/k8s/._secrets/<env>
  # Plain assignments, so a failed read stops the subshell (an export would hide it).
  AWS_ACCESS_KEY_ID=$(op read 'op://home-ops/velero/key-id')
  AWS_SECRET_ACCESS_KEY=$(op read 'op://home-ops/velero/application-key')
  AWS_DEFAULT_REGION=$(op read 'op://home-ops/velero/region')
  RESTIC_PASSWORD=$(op read 'op://home-ops/velero-repo-credentials/repository-password')
  s3_url=$(op read 'op://home-ops/velero/s3-url')
  bucket=$(op read 'op://home-ops/velero/bucket')
  RESTIC_REPOSITORY="s3:$s3_url/$bucket/etcd"
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION RESTIC_PASSWORD RESTIC_REPOSITORY
  new=$(mktemp -d ./backup-new.XXXXXX)
  restic restore latest --tag etcd --target "$new" --verify
  test -s "$new/etcd-snapshot.db"
  test -s "$new/pki.tar.gz"
  tar -tzf "$new/pki.tar.gz" > /dev/null
  if [ -d backup ]; then
    test ! -e backup.swap
    mv backup backup.swap
    mv "$new" backup || { mv backup.swap backup; exit 1; }
    rm -rf backup.previous
    mv backup.swap backup.previous
  else
    mv "$new" backup
  fi
)
```

When it works, `backup/etcd-snapshot.db` and `backup/pki.tar.gz` are the files `provision --restore` reads, and `backup.previous` holds the pair you had before. Delete `backup.previous` once you no longer need it. The files hold private keys: never print, commit or share them.

If it fails or is interrupted, run `cd resources/k8s/._secrets/<env>` from the repository root, look at what is there and take the first case that fits. The command refuses to run while `backup.swap` exists, so settle that folder first. The commands below are relative to that folder. When you are done, go back to the repository root (`cd -`) before you run the download again, because it starts with the same `cd`.

| What you see                                  | What it means                                                             | What to do                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `backup` and `backup-new.*`, no `backup.swap` | It failed before installing. `backup` is unchanged.                       | Delete `backup-new.*` and run it again.                                                       |
| `backup.swap` and no `backup`                 | It stopped between the two moves. `backup.swap` is the pair you had.      | Run `mv backup.swap backup`, delete `backup-new.*`, and run it again.                         |
| `backup` and `backup.swap`                    | The new pair is installed in `backup`. `backup.swap` is the pair you had. | Run `rm -rf backup.previous && mv backup.swap backup.previous` and delete any `backup-new.*`. |

## Check

- `kubectl get cronjob,jobs -n velero` shows `etcd-backup` and a completed job within 6 hours of the merge.
- `kubectl logs -n velero job/<job> -c upload` ends with `read back etcd-snapshot.db: identical` and `read back pki.tar.gz: identical`.
- `kube_cronjob_status_last_successful_time{namespace="velero",cronjob="etcd-backup"}` is recent.

## Files

| File                                               | Purpose                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------ |
| [`cronjob.yaml`](cronjob.yaml)                     | The CronJob: snapshot, check, upload                               |
| [`scripts/etcd-backup.sh`](scripts/etcd-backup.sh) | Upload, read back and prune, mounted through a generated ConfigMap |
