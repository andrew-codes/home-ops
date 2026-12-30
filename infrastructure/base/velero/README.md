# Offsite backup

Three paths put the data that cannot be recreated offsite. The local replication of `fast/k8s` to `tank/replicas/fast-k8s` stays as it is, and it does not go offsite, because a zvol has no files for the TrueNAS cloud sync to upload (see [Backup caveat](../truenas-csi/README.md#backup-caveat)).

| Path                             | What it covers                                                                    | How it gets offsite                                                      |
| -------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Velero, CSI snapshot, data mover | The PVCs labelled `backup.smith-simms.family/offsite: "true"`, on `truenas-iscsi` | Kopia uploads the files to a Backblaze B2 bucket                         |
| `pg_dump` CronJob                | The Home Assistant PostgreSQL database                                            | A dump on the NFS share the TrueNAS Backblaze cloud sync uploads         |
| `etcd-backup` CronJob            | An etcd snapshot and `/etc/kubernetes/pki` of `k8s-main`                          | Restic uploads them, encrypted, to the `etcd/` prefix of the same bucket |

## What is in scope

In scope, because the data cannot be recreated:

| PVC                      | Workload               |
| ------------------------ | ---------------------- |
| `zwave`                  | Z-Wave JS              |
| `mqtt-data`              | Mosquitto              |
| `homebox-data`           | Homebox                |
| `golinks-data`           | golinks                |
| `couch-colors-votes`     | couch-colors collector |
| `ps5-config`             | PS5 MQTT bridge        |
| `control4-licenses-data` | Control4 licenses      |

The Home Assistant database is not in the Velero scope. A block-level snapshot of a running PostgreSQL volume is only crash-consistent, so the database goes through a logical `pg_dump` instead.

Out of scope, because they can be refilled or live elsewhere: `asset-catalog-data`, `couch-colors-data`, `remodel-gallery-captures` (large and refilled by hand), and `home-assistant-config` (stays NFS, on a TrueNAS dataset with its own ZFS snapshots and replication).

The scope is the label `backup.smith-simms.family/offsite: "true"` on the PVC manifests under [`deployments`](../../../deployments). To add a volume to the offsite backup, label its PVC. The Schedule selects on that label only, and backs up only `persistentvolumeclaims` and `persistentvolumes`. Pods, Secrets and ConfigMaps are in git.

## How the Velero backup works

1. At 04:30 UTC the Schedule `velero-offsite` (key `offsite` in the HelmRelease) creates a Backup of the labelled PVCs in `default`.
2. Velero takes a CSI `VolumeSnapshot` of each, with the class [`truenas-velero`](volumesnapshotclass.yaml). The class uses deletion policy `Delete`, unlike `truenas-snapshotclass`, so the temporary ZFS snapshot is removed once the upload is done.
3. The data mover clones the snapshot to a temporary volume in the `velero` namespace. The node agent reads it and uploads the files to the bucket with kopia, encrypted with the repository password. The upload is file level, so a restore does not depend on TrueNAS or on the storage class.
4. Backups expire after 30 days (`ttl: 720h`). Velero deletes the expired data from the bucket.

A snapshot of a mounted volume is crash-consistent, which is fine for these small, simple stores.

## Turn-on

The Flux Kustomization `velero` in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml) is on. It was merged with `suspend: true`, the same turn-on pattern as `truenas-csi`, and a PR removed that line once the conditions below held. The `pg_dump` CronJob was never gated: it only needs the existing PostgreSQL and the existing NFS share.

Velero needs all of this:

1. The `truenas-csi` Kustomization is on and healthy. A PVC on the `nfs` class has no CSI snapshot, so it is not backed up until the volume migration moves it (see [`../truenas-csi/migration`](../truenas-csi/migration/README.md)). Velero is on before the first in-scope volume moves: the migration checks it with `velero-gate.sh`, moves each in-scope volume only when the previous one has a completed backup, and takes a backup right after each move.
2. The bucket and the B2 key exist, and the 1Password fields below are filled.
3. The sealed secrets are committed.

To pause it again, add `suspend: true` back to `velero` in a PR. Do not use `flux suspend` or `flux resume`: the parent Kustomization applies the file again and undoes it.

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

The field names are registered in [`packages/configuration-1password`](../../../packages/configuration-1password/src/index.ts). To create the empty items, run the 1Password generator and fill the values in. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```sh
OP_VAULT=<vault> yarn nx g @ha/secrets:1password production
```

### 3. Seal

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```sh
OP_VAULT=<vault> yarn nx g @ha/secrets:seal production
```

The generator writes `infrastructure/production/velero/velero-sealed.yaml` and `velero-repo-credentials-sealed.yaml`, and lists them in that directory's `kustomization.yaml`. It builds the credentials file `cloud` from `key-id` and `application-key`. The Secrets belong to the `velero` Kustomization and not to the shared `secrets` one, because the namespace does not exist before this Kustomization creates it. The run fails for a missing field, so fill 1Password first. Commit the two files before Velero is turned on.

The HelmRelease reads `bucket`, `s3-url` and `region` from the Secret `velero` through `valuesFrom`, and the credentials from its `cloud` key. The repository password is read by Velero from the Secret `velero-repo-credentials`, key `repository-password`.

### 4. Check it

After the Kustomization is on:

```sh
kubectl -n velero get backupstoragelocations      # backblaze, PHASE Available
velero backup create manual-check --from-schedule velero-offsite --wait
velero backup describe manual-check --details     # Phase Completed, DataUploads Completed
```

Then run the restore check below.

### Troubleshooting

**The backup is `Completed` but there is no DataUpload (`no Completed DataUpload for ps5-config`).** The Velero server runs without the `EnableCSI` feature flag, so it takes no CSI snapshots and skips the data mover. `velero backup describe <backup> --details` shows `Snapshot Move Data: true` and `Velero-Native Snapshot PVs: true`, one warning per PV `VolumeSnapshotter plugin doesn't support data movement`, no CSI VolumeSnapshots, and `kubectl get datauploads -n velero` is empty. The HelmRelease sets `configuration.features: EnableCSI`, which the chart passes as `--features=EnableCSI` to both the `velero` Deployment and the `node-agent` DaemonSet. Check that the flag is on the running pods:

```sh
kubectl get deploy velero -n velero -o jsonpath='{.spec.template.spec.containers[0].args}'
kubectl get ds node-agent -n velero -o jsonpath='{.spec.template.spec.containers[0].args}'
```

Both must contain `--features=EnableCSI`. If the Deployment has it and the backup still has no DataUpload, check that exactly one VolumeSnapshotClass carries `velero.io/csi-volumesnapshot-class: "true"` for the driver `csi.truenas.io` (`kubectl get volumesnapshotclass -L velero.io/csi-volumesnapshot-class`), and that the PVC is on `truenas-iscsi` and carries the offsite label. After a change, wait for Flux to roll both workloads, then take a new backup: an existing backup is not repaired.

**`backblaze` is `Unavailable`: `failed to refresh cached credentials, no EC2 IMDS role found`.** The credentials file in the Secret `velero` (key `cloud`) is malformed, so the AWS SDK finds no key and falls back to the instance role. The usual cause is whitespace in the 1Password fields `velero/key-id` or `velero/application-key`, typically a leading or trailing newline from a paste. The `aws_access_key_id=` line is then empty and the key id sits on the next line. Check the sealed value without printing the secrets:

```sh
kubectl get secret velero -n velero -o jsonpath='{.data.cloud}' | base64 -d | awk '/^\[default\]$/ {print; next} /^aws_(access_key_id|secret_access_key)=[[:space:]]*[^[:space:]]/ {sub(/=.*/, "=<hidden>"); print; next} /^aws_(access_key_id|secret_access_key)=[[:space:]]*$/ {sub(/=.*/, "=<empty>"); print; next} {print "<another line, hidden>"}'
```

It must print exactly three lines: `[default]`, `aws_access_key_id=<hidden>` and `aws_secret_access_key=<hidden>`. A fourth line, `<empty>` or `<another line, hidden>` means a stray newline or another fault in the file.

**Velero logs `Invalid s3 url s3.us-west-000.backblazeb2.com, URL must be valid according to net/url Parse and start with http:// or https://`.** The 1Password field `velero/s3-url` has no scheme. Check what the Secret holds: `kubectl get secret velero -n velero -o jsonpath='{.data.s3-url}' | base64 -d` (the URL is not a secret). The value must look like `https://s3.us-west-000.backblazeb2.com`. The seal generator now fails when `s3-url` is not an `http(s)` URL with a host. Fix the field in 1Password, then seal, commit, merge and restart Velero as below.

The seal generator trims whitespace around `bucket`, `s3-url`, `region`, `key-id` and `application-key`, and fails with the field name when a value is empty or has whitespace inside. It leaves `repository-password` as it is, because trimming it would change the password of an existing kopia repository. To fix a Secret sealed before that check:

1. Remove the stray whitespace from the 1Password fields `velero/key-id` and `velero/application-key`.
2. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first. Then run `OP_VAULT=home-ops yarn nx g @ha/secrets:seal production`, commit and merge.
3. Restart Velero so it reads the new Secret: `kubectl rollout restart deploy/velero -n velero`.

## Restore

### Velero volumes

Restore a PVC into its own namespace and name, and pause its app first. Without the pause, Flux makes an empty PVC in place of the one you delete. Velero skips a PVC that exists, restores nothing and still says `Completed`.

1. Pause the app, as in step 1 of [If an app has an empty volume, or its zvol is gone](../../../resources/k8s/README.md#if-an-app-has-an-empty-volume-or-its-zvol-is-gone). That step suspends the Kustomization `default` too, because it undoes the suspend of the others.
2. Delete the broken PVC. Its zvol stays on TrueNAS (reclaim policy `Retain`).

   ```sh
   kubectl delete pvc <pvc> -n default
   ```

3. Restore it. `<restore>` is a new name of your choice. Velero restores every PVC of the backup that the cluster does not have, and skips the others.

   ```sh
   velero backup get                                   # pick a backup
   velero restore create <restore> --from-backup <backup> \
     --include-resources persistentvolumeclaims,persistentvolumes \
     --selector backup.smith-simms.family/offsite=true \
     --wait
   ```

   The data mover downloads the files from the bucket into a new volume on the default storage class.

4. Check that the restore has a `Completed` line for the PVC. If it has no line, Velero skipped the PVC.

   ```sh
   kubectl -n velero get datadownloads -l velero.io/restore-name=<restore>
   ```

5. Start the app again, as in step 3 of the same section, and check its data.

If you want to keep the broken PVC, restore into a scratch namespace instead and copy the files while the app is paused.

To restore on a machine without the cluster's backups, install Velero against the same bucket with the same `repository-password`. It syncs the backup list from the bucket on its own.

### Home Assistant database

The dumps are in `tank/backups/home-assistant/postgres` on TrueNAS, named `homeassistant-<UTC time>.dump`, in PostgreSQL custom format. The newest 14 are kept. The TrueNAS Backblaze cloud sync uploads the share at 07:00.

These steps do not suspend Flux. Git sets no replica count for Home Assistant, so Flux leaves it at 0 until you start it.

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

The script restores the dump into a throwaway `postgres:18.3` container with Docker and checks that the recorder tables hold rows. Docker removes the container and its copy of the database when the check ends, also when you stop it. After a `kill -9` the container finishes the check first. If you stop the script while Docker still creates the container, an empty container stays, without a copy of the database. Docker removes it when Docker itself next starts. It touches no cluster. Mount the NFS share, or download the dump from the Backblaze copy of the share, to test the real offsite file.

## etcd backup

The CronJob `etcd-backup` in this namespace saves an etcd snapshot and the Kubernetes PKI every 6 hours and uploads them with restic to the prefix `etcd/` of the same bucket, as `etcd-snapshot.db` and `pki.tar.gz`, the files `provision --restore` reads. Velero's own data is under `k8s/`. It uses the Secrets `velero` and `velero-repo-credentials` from this README and no new secret. How it works, how to download the newest copy and how to change it: [`../etcd-backup/README.md`](../etcd-backup/README.md).

It shares the bucket key and `repository-password` with Velero, so the rule above about not reusing a password does not hold for this repository. If `repository-password` ever changes, run `restic key passwd` on the `etcd/` repository too. Someone who takes over the cluster can delete both repositories with that key. The nightly VM backup of `k8s-main` is a separate copy that does not use it.

## Alerts and monitoring

Velero serves Prometheus metrics on port 8085 (`http-monitoring`), from the `velero` Service and from each `node-agent` pod. The HelmRelease needs no setting for it: the chart enables `metrics` by default. The vmagent jobs `velero` (endpoints of the `velero` Service) and `velero-node-agent` (pods labelled `name=node-agent`, with a `node` label) in [`deployments/base/metrics/helm-release.yaml`](../../../deployments/base/metrics/helm-release.yaml) scrape them. `TargetDown` (`up == 0`) fires for a scrape target that vmagent found and cannot reach; it does not fire when no target is found at all, so check the `Scrape targets up` panel too.

The Grafana dashboard `Velero backups` (uid `velero-backups`, [`dashboards/velero.json`](../../../deployments/base/grafana/dashboards/velero.json)) reads them, and reads each Backup, each maintenance Job and the maintenance history of each BackupRepository from kube-state-metrics:

| Panel                                  | Series                                                                                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hours since last backup                | `velero_backup_last_successful_timestamp` of `velero-offsite`, red past 26 hours                                                                                                                                                       |
| Failed backups, last 26 h              | `velero_backup_{failure,partial_failure,validation_failure}_total` of `velero-offsite`. Not `velero_backup_last_status`, which Velero resets to 1 on every resync                                                                      |
| Backblaze location                     | `velero_backup_location_status_gauge`                                                                                                                                                                                                  |
| Backups per day, items                 | `velero_backup_{success,partial_failure,failure,validation_failure}_total`, `velero_backup_items_total`, `velero_backup_items_errors`. Backups without a schedule show as `no schedule`                                                |
| Backup duration, data-mover operations | `kube_velero_backup_*` from kube-state-metrics, one series per Backup. Not `velero_backup_duration_seconds` or `velero_csi_snapshot_*_total`                                                                                           |
| DataUploads per node                   | `podVolume_data_upload_{success,failure,cancel}_total`, per node                                                                                                                                                                       |
| Repository maintenance duration        | `kube_job_created`, `kube_job_status_completion_time` and `kube_job_labels` of the maintenance Jobs, from kube-state-metrics. Not `velero_repo_maintenance_duration_seconds`                                                           |
| Repository maintenance                 | `kube_job_status_completion_time` and `kube_job_labels` for successes, `kube_velero_backuprepository_maintenance_start_timestamp_seconds` for failures, from kube-state-metrics. Not `velero_repo_maintenance_{success,failure}_total` |
| Restores                               | `velero_restore_*_total`                                                                                                                                                                                                               |

kube-state-metrics turns each Velero Backup into `kube_velero_backup_*` series with the Backup's name, `schedule` and `start_time` labels: its start and completion time, and the item operations it attempted, completed and failed. The custom resource state config and the read access to `backups.velero.io` and `backuprepositories.velero.io` are in its HelmRelease, [`exporters/kube-state-metrics.yaml`](../../../deployments/base/exporters/kube-state-metrics.yaml). Backup duration averages completion minus start over the backups that finished in the last 24 hours. With `snapshotMoveData`, each CSI snapshot is one item operation of its backup: the snapshot and the DataUpload that moves it to the bucket. Data-mover operations sums the item operations of the backups that started in the last 24 hours, so a running backup shows its attempts before its results, and a result stays for its backup's 24 hours. A CSI snapshot that fails before its DataUpload starts never becomes an item operation, so that panel does not show it. Its backup ends partially failed or failed, which Failed backups, last 26 h counts. Both panels take each Backup's last exported values over the past day, so a Backup deleted within its 24 hours still counts. They tell runs apart by name and start time. If you delete `manual-check` and create it again, both runs count, and a Backup that Velero syncs back from the bucket counts once. Data-mover operations reads 0 when Backups are exported but none started in the window, and No data when kube-state-metrics exports no Backup at all.

Velero's own series cannot give these two panels. Its `velero_csi_snapshot_*_total` counters stay at 0 when a backup moves its snapshot data, and the node agent's DataUpload counters carry a node but no schedule. Velero creates its `velero_backup_duration_seconds` histogram at the first backup after it starts. If the Velero container restarts after one backup and then finishes another, the histogram's count reads 1 before and after, and `increase()` finds no backup.

Repository maintenance duration has the same trouble with Velero's `velero_repo_maintenance_duration_seconds` histogram, so it reads the Jobs instead. Velero runs each maintenance as a Job named `<repository>-maintain-job-<time>`, about once an hour, and keeps the last three. The panel takes each Job's last exported creation and completion time over the past 7 days, so a run still counts after its Job is deleted, and averages completion minus creation over the runs that finished in that time. A failed Job has no completion time and does not count.

Repository maintenance counts the same runs as its successes. Velero's `velero_repo_maintenance_{success,failure}_total` counters start again at each Velero restart and never count a run that finishes while Velero restarts. Failures come from the history that Velero keeps in each BackupRepository (`status.recentMaintenance`, the last three runs). Velero adds an interrupted run to it when it starts again, and it also lists a run whose Job Velero could not create, which leaves no Job to read. kube-state-metrics exports each of those runs with its `result` and `start_time`. The panel counts the failed ones that started in the past 7 days. Successes and failures each read 0 when a repository with a history had none, so two zeros mean that maintenance stopped. Velero tries a failed maintenance again every 5 minutes, so one lasting problem counts many times.

When a repository name is longer than 36 characters, Velero names its Jobs `repo-maintain-job-<time>`, so the Job name does not tell two such repositories apart. Both maintenance panels use the label `velero.io/repo-name` that Velero puts on each Job instead. kube-state-metrics exports it as `kube_job_labels` because of `metricLabelsAllowlist` in its HelmRelease. If a run's label was never exported, the panels take the repository from the Job name, or show the run as `unattributed` when that name is `repo-maintain-job-<time>`. For a repository name longer than 63 characters the label holds a hash, so the panels show that hash, and Repository maintenance shows no 0 for its successes. The failures in Repository maintenance carry the BackupRepository's own name, so none of this applies to them.

The test in [`apps/grafana`](../../../apps/grafana) runs the queries of both panels on made-up runs, with failures, with restarts between and during them, and with long repository names: `yarn nx test grafana` (it needs Docker).

Velero starts the counters of a schedule at 0 when the schedule exists. Hours since last backup is empty before the first backup, and Backup duration is empty when no backup finished in the last 24 hours. `VeleroBackupStale` fires once the last successful backup of `velero-offsite` has been over 26 hours old for 15 minutes. Hours since last backup turns red at the 26 hour mark, 15 minutes before the alert. `HomeAssistantDatabaseBackupStale` does the same for the `pg_dump` CronJob. So a failed, partially failed or skipped night alerts about 2 hours 15 minutes after its schedule. `VeleroBackupMissing` and `HomeAssistantDatabaseBackupMissing` fire when last-success reporting has been unavailable for 26 hours. They are warnings, so they push to everyone: see [Nightly backups](../../../deployments/base/alerting/README.md#nightly-backups). The `etcd-backup` CronJob has its own, `EtcdBackupStale` and `EtcdBackupMissing`. A failed nightly dump leaves a failed Job (`kubectl get jobs -l app=home-assistant-postgres-backup`), and the last three are kept.

## Files

| File                                                                                     | Purpose                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`helm-release.yaml`](helm-release.yaml)                                                 | Velero, the AWS plugin for B2, the node agent and the `offsite` Schedule |
| [`volumesnapshotclass.yaml`](volumesnapshotclass.yaml)                                   | The CSI snapshot class Velero uses, deletion policy `Delete`             |
| [`scripts/restore-check.sh`](scripts/restore-check.sh)                                   | Restore check for the Velero backup                                      |
| [`etcd-backup`](../etcd-backup/README.md)                                                | The etcd snapshot and PKI CronJob                                        |
| [`backup-cronjob.yaml`](../../../deployments/base/home-assistant-db/backup-cronjob.yaml) | The nightly `pg_dump` CronJob                                            |
| [`backup-dump.sh`](../../../deployments/base/home-assistant-db/backup-dump.sh)           | The dump, check and prune script the CronJob runs                        |
| [`restore-check.sh`](../../../deployments/base/home-assistant-db/restore-check.sh)       | Restore check for the dump                                               |
