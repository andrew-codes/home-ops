# Offsite backup

Two paths put the data that cannot be recreated offsite. The local replication of `fast/k8s` to `tank/replicas/fast-k8s` stays as it is, and it does not go offsite, because a zvol has no files for the TrueNAS cloud sync to upload (see [Backup caveat](../truenas-csi/README.md#backup-caveat)).

| Path                             | What it covers                                                                    | How it gets offsite                                              |
| -------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Velero, CSI snapshot, data mover | The PVCs labelled `backup.smith-simms.family/offsite: "true"`, on `truenas-iscsi` | Kopia uploads the files to a Backblaze B2 bucket                 |
| `pg_dump` CronJob                | The Home Assistant PostgreSQL database                                            | A dump on the NFS share the TrueNAS Backblaze cloud sync uploads |

## What is in scope

In scope, because the data cannot be recreated:

| PVC                                | Workload               |
| ---------------------------------- | ---------------------- |
| `zwave`                            | Z-Wave JS              |
| `mqtt-data`                        | Mosquitto              |
| `homebox-data`                     | Homebox                |
| `golinks-data`                     | golinks                |
| `couch-colors-votes`               | couch-colors collector |
| `ps5-config`                       | PS5 MQTT bridge        |
| `home-assistant-app-daemon-config` | AppDaemon              |

The Home Assistant database is not in the Velero scope. A block-level snapshot of a running PostgreSQL volume is only crash-consistent, so the database goes through a logical `pg_dump` instead.

Out of scope, because they can be refilled or live elsewhere: `asset-catalog-data`, `couch-colors-data`, `remodel-gallery-captures` (large and refilled by hand), and `home-assistant-config` (stays on NFS, with its own backups on the same share).

The scope is the label `backup.smith-simms.family/offsite: "true"` on the PVC manifests under [`deployments`](../../../deployments). The label of `ps5-config` and `home-assistant-app-daemon-config` is added by the change that moves that volume to `truenas-iscsi`, like the label of the others that are still on NFS. To add a volume to the offsite backup, label its PVC. The Schedule selects on that label only, and backs up only `persistentvolumeclaims` and `persistentvolumes`. Pods, Secrets and ConfigMaps are in git.

## How the Velero backup works

1. At 04:30 UTC the Schedule `velero-offsite` (key `offsite` in the HelmRelease) creates a Backup of the labelled PVCs in `default`.
2. Velero takes a CSI `VolumeSnapshot` of each, with the class [`truenas-velero`](volumesnapshotclass.yaml). The class uses deletion policy `Delete`, unlike `truenas-snapshotclass`, so the temporary ZFS snapshot is removed once the upload is done.
3. The data mover clones the snapshot to a temporary volume in the `velero` namespace. The node agent reads it and uploads the files to the bucket with kopia, encrypted with the repository password. The upload is file level, so a restore does not depend on TrueNAS or on the storage class.
4. Backups expire after 30 days (`ttl: 720h`). Velero deletes the expired data from the bucket.

A snapshot of a mounted volume is crash-consistent, which is fine for these small, simple stores.

## Merge is gated

The Flux Kustomization `velero` in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml) has `suspend: true`, the same turn-on pattern as `truenas-csi`. Merging creates it suspended and installs nothing. The `pg_dump` CronJob is not gated: it only needs the existing PostgreSQL and the existing NFS share, and it starts on the first night after the `apps` Kustomization applies it.

Turn Velero on only when all of this is true:

1. The `truenas-csi` Kustomization is on and healthy. A PVC on the `nfs` class has no CSI snapshot, so it is not backed up until the volume migration moves it (see [`../truenas-csi/migration`](../truenas-csi/migration/README.md)). Turn Velero on before the first in-scope volume moves: the migration checks it with `velero-gate.sh`, moves each in-scope volume only when the previous one has a completed backup, and takes a backup right after each move.
2. The bucket and the B2 key exist, and the 1Password fields below are filled.
3. The sealed secrets are committed.

To turn it on, open a PR that removes the `suspend: true` line from `velero`. Do not use `flux resume`: the parent Kustomization applies the file again and suspends it again.

## Captain: what to create

### 1. Backblaze B2

1. Create a **private** bucket. Turn on server-side encryption if you want it on top of kopia's own encryption. Keep the default lifecycle rule "keep only the last version", because Velero manages its own retention.
2. Create an **application key** restricted to that bucket, with read and write access. Do not use the master key.
3. Note the bucket's S3 endpoint, shown on the bucket page, such as `https://s3.us-west-004.backblazeb2.com`, and its region, the middle part of it (`us-west-004`).

### 2. 1Password

Create these two items in the vault the seal generator reads:

| Item                      | Field                 | Value                                                                         |
| ------------------------- | --------------------- | ----------------------------------------------------------------------------- |
| `velero`                  | `bucket`              | The bucket name                                                               |
| `velero`                  | `s3-url`              | The S3 endpoint, with `https://`                                              |
| `velero`                  | `region`              | The region, for example `us-west-004`                                         |
| `velero`                  | `key-id`              | The application key ID (`keyID`)                                              |
| `velero`                  | `application-key`     | The application key (`applicationKey`)                                        |
| `velero-repo-credentials` | `repository-password` | A long random password for the kopia repository. Generate it, never reuse one |

The repository password encrypts every backup. **If it is lost the backups cannot be read**, so it lives in 1Password and nowhere else needs it. Changing it later does not re-encrypt the existing repository, so pick it once.

The field names are registered in [`packages/configuration-1password`](../../../packages/configuration-1password/src/index.ts). To create the empty items, run the 1Password generator and fill the values in:

```sh
OP_VAULT=<vault> yarn nx g @ha/secrets:1password production
```

### 3. Seal

```sh
OP_VAULT=<vault> yarn nx g @ha/secrets:seal production
```

The generator writes `infrastructure/production/velero/velero-sealed.yaml` and `velero-repo-credentials-sealed.yaml`, and lists them in that directory's `kustomization.yaml`. It builds the credentials file `cloud` from `key-id` and `application-key`. The Secrets belong to the `velero` Kustomization and not to the shared `secrets` one, because the namespace does not exist before this Kustomization creates it. The run fails for a missing field, so fill 1Password first. Commit the two files in the same PR that removes `suspend: true`.

The HelmRelease reads `bucket`, `s3-url` and `region` from the Secret `velero` through `valuesFrom`, and the credentials from its `cloud` key. The repository password is read by Velero from the Secret `velero-repo-credentials`, key `repository-password`.

### 4. Check it

After the Kustomization is on:

```sh
kubectl -n velero get backupstoragelocations      # backblaze, PHASE Available
velero backup create manual-check --from-schedule velero-offsite --wait
velero backup describe manual-check --details     # Phase Completed, DataUploads Completed
```

Then run the restore check below.

## Restore

### Velero volumes

Restore a PVC into its own namespace and name. Delete the broken PVC first, or restore into a scratch namespace and copy the files.

```sh
velero backup get                                   # pick a backup
velero restore create --from-backup <backup> \
  --include-resources persistentvolumeclaims,persistentvolumes \
  --selector backup.smith-simms.family/offsite=true \
  --wait
```

The data mover downloads the files from the bucket into a new volume on the default storage class. Check the progress with `kubectl -n velero get datadownloads`. Scale the workload down before the restore and up again after, so no pod holds the volume.

To restore on a machine without the cluster's backups, install Velero against the same bucket with the same `repository-password`. It syncs the backup list from the bucket on its own.

### Home Assistant database

The dumps are in `tank/backups/home-assistant/postgres` on TrueNAS, named `homeassistant-<UTC time>.dump`, in PostgreSQL custom format. The newest 14 are kept. The TrueNAS Backblaze cloud sync uploads the share at 07:00.

```sh
# Scale Home Assistant down, so nothing writes while the restore runs.
kubectl scale deploy/home-assistant --replicas=0
# Copy the dump into the PostgreSQL pod, then restore over the database.
kubectl cp homeassistant-<time>.dump home-assistant-postgres-0:/tmp/restore.dump
kubectl exec home-assistant-postgres-0 -- sh -c \
  'pg_restore --clean --if-exists --no-owner -U "$POSTGRES_USER" -d homeassistant /tmp/restore.dump'
kubectl scale deploy/home-assistant --replicas=1
```

These commands write to the cluster. The captain runs them, never an agent session.

## Restore checks

Run both after the first backup, and after any change to the backup path.

### Velero backup

```sh
infrastructure/base/velero/scripts/restore-check.sh            # newest backup of the velero-offsite schedule
infrastructure/base/velero/scripts/restore-check.sh <backup>   # a specific backup
```

The script restores the backup into the scratch namespace `velero-restore-check`, so the live PVCs stay untouched. It reads each expected PVC from a read-only pod, fails when a PVC is missing or empty, and deletes the namespace at the end. Without `EXPECTED_PVCS` it expects the labelled PVCs that are on `truenas-iscsi` at that moment, which is what a backup can contain during the volume migration. The storage class has reclaim policy `Retain`, so each run leaves one orphan zvol per PVC under `fast/k8s`. The script prints their PV names, and the captain removes the zvols and targets on TrueNAS.

### Home Assistant dump

```sh
deployments/base/home-assistant-db/restore-check.sh /path/to/homeassistant-<time>.dump
```

The script restores the dump into a throwaway `postgres:18.3` container with Docker, checks that the recorder tables hold rows, and removes the container. It touches no cluster. Mount the NFS share, or download the dump from the Backblaze copy of the share, to test the real offsite file.

## Alerts and monitoring

Velero exposes metrics on port 8085, and the node agent logs each upload. A failed nightly dump leaves a failed Job (`kubectl get jobs -l app=home-assistant-postgres-backup`), and the last three are kept. Wiring both into the existing alert rules is not part of this change.

## Files

| File                                                                                     | Purpose                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`helm-release.yaml`](helm-release.yaml)                                                 | Velero, the AWS plugin for B2, the node agent and the `offsite` Schedule |
| [`volumesnapshotclass.yaml`](volumesnapshotclass.yaml)                                   | The CSI snapshot class Velero uses, deletion policy `Delete`             |
| [`scripts/restore-check.sh`](scripts/restore-check.sh)                                   | Restore check for the Velero backup                                      |
| [`backup-cronjob.yaml`](../../../deployments/base/home-assistant-db/backup-cronjob.yaml) | The nightly `pg_dump` CronJob                                            |
| [`backup-dump.sh`](../../../deployments/base/home-assistant-db/backup-dump.sh)           | The dump, check and prune script the CronJob runs                        |
| [`restore-check.sh`](../../../deployments/base/home-assistant-db/restore-check.sh)       | Restore check for the dump                                               |
