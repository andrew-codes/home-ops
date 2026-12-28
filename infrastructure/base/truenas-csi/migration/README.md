# Moving the volumes from NFS to TrueNAS iSCSI

Scripts the captain runs, one volume at a time, to move every PVC from the Synology NFS class to `truenas-iscsi`. Agent sessions never run them: they change the cluster. The `nfs-provisioner` and the `nfs` class were removed after the moves; rollback re-binds the retained old PV and needs neither, and nothing here deletes an old PV, a Synology directory or a zvol.

`home-assistant-config` stays on NFS. It is the only PVC mounted by more than one workload (Home Assistant and the hand-run migrate Job). `piper-data-pvc` and `whisper-data-pvc` were in `deployments/production/alexa`. The `alexa` Kustomization is off, so they were not moved, and their claims were removed with the `nfs` class. The change that turns `alexa` on must give its deployments new storage.

## The scripts

| Script                                                             | What it does                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`measure.sh`](measure.sh)                                         | Read-only `du` pod per PVC. The NFS metrics show the whole Synology volume, so this is the only real size                                                                                                                                   |
| [`preflight.sh`](preflight.sh)                                     | Read-only checks: cluster, classes, data fits the target, backup gate, `pg_dump` freshness                                                                                                                                                  |
| [`portal-cutover.sh`](portal-cutover.sh)                           | Moves every iSCSI session to the storage network: status (no cable), preflight, controller restart, canary, recycle, verify (cables). See the [driver README](../README.md#moving-iscsi-to-the-storage-network)                             |
| [`velero-gate.sh`](velero-gate.sh)                                 | Read-only: Velero is on, storage is Available, and a first moved volume really reached the bucket                                                                                                                                           |
| [`migrate-volume.sh`](migrate-volume.sh)                           | The move itself, in phases                                                                                                                                                                                                                  |
| [`volumes.sh`](volumes.sh)                                         | The table of units: PVCs, Flux Kustomization, workload, backup scope                                                                                                                                                                        |
| [`jobs/copy.sh`](jobs/copy.sh), [`jobs/verify.sh`](jobs/verify.sh) | What runs inside the copy and the verify Job                                                                                                                                                                                                |
| [`tests/migration.test.sh`](tests/migration.test.sh)               | Offline tests with stubs for `kubectl`, `ssh` and `op`                                                                                                                                                                                      |
| [`tests/flux-pause.test.sh`](tests/flux-pause.test.sh)             | Offline: both scripts against a stub `kubectl` that plays Flux. Nothing starts an app that a script has stopped                                                                                                                             |

Every script prints `PASS:` or `FAIL:` per check and a last `PASS:` or `FAIL:` line, exits 1 on a failure, reads the cluster to see what is done already, and can be started again. `--dry-run` prints each change instead of making it. `--yes` skips the confirmation. State (the old PV name, the NFS path, the saved replica counts, the copy logs) is kept in `~/.local/state/home-ops-volume-migration/` (`MIGRATE_STATE_DIR`), outside git.

## Order

One PR per unit. Merge and run them in this order, each one only after the previous finished. Every PR needs the first one (the scripts) on `main`.

| #   | Unit                               | PVCs                                                                  | Velero scope                       |
| --- | ---------------------------------- | --------------------------------------------------------------------- | ---------------------------------- |
| 1   | (scripts and docs)                 | none                                                                  |                                    |
| 2   | `remodel-gallery-captures`         | `remodel-gallery-captures` 100Gi to 50Gi                              |                                    |
| 3   | `grafana`                          | `grafana` 1Gi (Helm release)                                          |                                    |
| 4   | `asset-catalog-data`               | `asset-catalog-data` 500Gi                                            |                                    |
|     | **Captain turns Velero on**        | bucket, 1Password, sealed secrets, PR removing `suspend`              |                                    |
| 5   | `ps5-config`                       | `ps5-config` 1Gi                                                      | yes                                |
| 6   | `couch-colors`                     | `couch-colors-data` 500Gi to 10Gi, `couch-colors-votes`               | yes (votes)                        |
| 7   | `homebox-data`                     | `homebox-data` 10Gi                                                   | yes                                |
| 8   | `golinks-data`                     | `golinks-data` 60Gi                                                   | yes                                |
| 9   | `victoria-logs-data`               | `victoria-logs-data` 50Gi                                             |                                    |
| 10  | `victoria-metrics-data`            | `victoria-metrics-data` 200Gi                                         |                                    |
| 11  | `mqtt-data`                        | `mqtt-data` 5Gi                                                       | yes                                |
| 12  | `zwave`                            | `zwave` 5Gi                                                           | yes                                |
| 13  | `home-assistant-config`            | `home-assistant-config` 150Gi, a static NFS PV on TrueNAS (see below) | no (ZFS snapshots and replication) |
| 14  | `home-assistant-postgres`          | `data-home-assistant-postgres-0` 20Gi (local PV)                      | no (`pg_dump`)                     |

`control4-licenses-data` has no row: its volume was made on `truenas-iscsi`, after the move. It is in the `MADE_ON_ISCSI` list of [`volumes.sh`](volumes.sh), so `portal-cutover.sh` recycles it and `migrate-volume.sh` refuses it. When you add another app with a `truenas-iscsi` volume, give it a unit there and add it to that list. Otherwise `recycle all` leaves its volume on the old portal, and `verify` fails.

Sizes follow the request today, except the three the captain right-sized. Keep `golinks-data` at 60Gi and `victoria-metrics-data` at 200Gi until `measure.sh` shows the real use. A block volume can grow online but never shrink.

## Before the first move

```sh
infrastructure/base/truenas-csi/migration/measure.sh                 # real sizes, saved for preflight
TRUENAS_SSH="$(op read op://home-ops/truenas/username)@10.5.90.74" infrastructure/base/truenas-csi/migration/preflight.sh
```

The login is the `username` field of the `truenas` item in 1Password, the one [`apps/truenas`](../../../../apps/truenas/README.md) logs in with. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

Check that the replication task `fast/k8s` to `tank/replicas/fast-k8s` exists (the section "TrueNAS side" of the [driver README](../README.md)). Thick zvols reserve their full size: the targets add up to about 920Gi on a pool of about 1.8 TiB that the PBS VM shares.

## Moving one unit

Check out the PR branch of the unit, then:

```sh
M=infrastructure/base/truenas-csi/migration
$M/migrate-volume.sh <unit>            # preflight, quiesce, protect, swap, copy, verify
# the workload is down and the data is verified. Merge the PR. Then:
$M/migrate-volume.sh <unit> cutover    # checks origin/main, resumes Flux, starts the workload
$M/migrate-volume.sh <unit> backup-check   # Velero-scope units: take a backup, check the DataUpload
```

What the phases do:

1. **preflight**: the checks above, plus the PVC manifest of the PR says `truenas-iscsi` and `ReadWriteOnce`, the measured data fits with 25% headroom, and for a Velero-scope unit the backup gate passes.
2. **quiesce**: first switches a live Deployment that the PR moves to the `Recreate` strategy (`V_RECREATE` in `volumes.sh`) with a one-time patch that clears `rollingUpdate`, because Flux cannot apply `Recreate` over the defaulted `rollingUpdate` block. This patch is the whole fix: unit PRs only set `type: Recreate` in the manifest and do not null `rollingUpdate`. Then it suspends `default` and the app's Flux Kustomization (and the HelmRelease, and pauses the VictoriaMetrics operator resource), scales the workload to 0 and waits until no pod mounts the PVC. The replica counts are saved first. Flux stays suspended so that it does not undo this, and so that it never applies a PVC spec that differs from the bound one. `default` applies every other Kustomization and undoes their suspend, so it stays suspended too. Until `cutover` or `resume` turns it on again, changes in `clusters/production` wait. Finish one unit before you start the next, because `cutover` resumes every app that is still paused.
3. **protect**: sets the old PV to `Retain`, reads it back, and records its NFS server and path (or host path). `Retain` is what keeps the data when the swap removes the claim.
4. **swap**: deletes the old PVC (the PV and its data stay) and creates the new PVC on `truenas-iscsi`. The name stays the same. History: the `nfs` class that step 3 once guarded against had a `Delete` reclaim policy, which removed the Synology directory with the PVC; it was removed with the helper.
5. **copy**: a Job runs `rsync -aHAX --numeric-ids --exclude=/lost+found /src/ /dst/` as root. The old export is mounted read-only. There is no `--delete`, so a second run only adds.
6. **verify**: a second Job mounts both sides read-only and compares file, directory and link counts, total bytes, the `uid:gid` histogram, the root directory owner and mode, and checksums. Small, critical volumes (`full`) checksum every file. The big ones sample 500 random files and the 20 largest with a fixed seed. It prints `PASS:` or `FAIL:` per check and the workload stays down until all pass.
7. **cutover**: checks that `origin/main` has the new PVC, resumes Flux (and, once Flux has handled the reconcile request, prints the Flux message and fails when a Kustomization still reports Ready=False, instead of waiting; a Ready=False from before the request is ignored), starts the workload from the saved replica count (a workload that was at 0 stays at 0) and waits for it.
8. **backup-check**: for Velero-scope units, `velero backup create --from-schedule velero-offsite`, then a Completed backup and a Completed DataUpload per PVC.

### Merging first stalls a HelmRelease until cutover

Merge the PR of `grafana` before the script runs and Flux upgrades the release at once. Helm cannot change the class of the bound PVC, so the upgrade fails and the HelmRelease ends `Stalled` (`RetriesExceeded`). Resuming it does not retry. So `cutover` resets and forces the release (the same three annotations as `flux reconcile helmrelease grafana --reset --force`) and waits for `Ready`, with a bounded timeout. A `Stalled` or not Ready HelmRelease or Kustomization fails the phase at once and prints the Flux message. The workload stays down until that passes.

### Ownership, fsGroup and `lost+found`

`rsync --numeric-ids` as root copies the ids the node sees. The verify Job compares the `uid:gid` histogram, so a squashed Synology export shows up as a FAIL and not as a silent wrong owner. Kubelet applies `fsGroup` on mount for `mqtt` (1883) and Grafana (472). The other workloads rely on the copied ownership. A new ext4 volume has a root-owned `lost+found` in its root. The copy and every comparison leave it out, and no workload here needs an empty root. The Synology metadata (`@eaDir` folders and `#recycle`) is left out the same way.

### Home Assistant config (static NFS volume on TrueNAS)

`home-assistant-config` is the one volume that stays NFS, because Home Assistant and the one-off migrate Job share it. It moves from the Synology to the fixed dataset `fast/nfs/home-assistant-config` on TrueNAS, which the [apps/truenas play](../../../../apps/truenas/README.md) creates and shares (NFS for the node, SMB for the captain, with its own daily snapshot task and the `fast/nfs` replication). The cluster side is a static PV (`home-assistant-config-truenas`, Retain, `storageClassName: ""`) and the same-named PVC bound to it by `volumeName`, both in `deployments/base/home-assistant/volumes.yaml`. It is not in the Velero scope: its backup is the ZFS snapshots and their replication.

Run the TrueNAS play first (tag `home-assistant-config`). The volume holds about 73 GiB of config and history, so the PV and PVC ask for 150Gi, which clears the preflight's 25% headroom check, and the dataset quota is 150 GiB; the play raises the quota of an existing dataset to that and never lowers it. The unit works as the others, with these differences: `swap` applies the PV before the PVC and then mounts the export with a short pod, so a missing dataset or share fails there and not as a stuck copy; `copy` runs `rsync -aH` without ACLs and xattrs, because the dataset uses NFSv4 ACLs; `preflight` checks the dataset and both shares over `TRUENAS_SSH` when it is set. Home Assistant stops for the copy. Do it before the database, in the same maintenance window if you like.

### Home Assistant database

`home-assistant-postgres` stops Home Assistant first, takes an on-demand dump from the backup CronJob (`ha-pg-premigrate`), records the row counts of `states`, `events` and `statistics`, and stops PostgreSQL. The StatefulSet `volumeClaimTemplates` are immutable, so the swap deletes the StatefulSet with `--cascade=orphan` and Flux recreates it from the PR at cutover. Cutover compares the row counts and starts Home Assistant last. Run `deployments/base/home-assistant-db/restore-check.sh` on the new dump before the move. The old local PV `home-assistant-postgres-pv` stays in `pv.yaml`: removing it from the Kustomization would let Flux prune it.

## Backup gate

Velero only snapshots PVCs on `truenas-iscsi`, so offsite coverage of a volume starts after it moves. `velero-gate.sh` runs inside the preflight of every Velero-scope unit. It needs Velero on and the storage location Available. Once one labelled PVC is on iSCSI it also needs a Completed DataUpload for it, so the next volume cannot move before the first one reached the bucket. The old NFS volume stays as the copy until you remove it by hand. Before then the nightly TrueNAS snapshot of `fast/k8s` and its replication to `tank/replicas/fast-k8s` hold the data.

## Rollback

Any time before the old volume is removed by hand:

```sh
$M/migrate-volume.sh <unit> rollback [--copy-back]   # new PVC deleted, old PV re-bound to a recreated old PVC
# revert the PR of the unit and merge the revert, then:
$M/migrate-volume.sh <unit> resume
```

`--copy-back` first copies what was written to the new volume since cutover back to the old export (add-only). The new zvol stays on TrueNAS (`Retain`). Rollback also deletes the copy and verify Jobs of the unit, because their finished pods keep the new PVC in use. Remove old PVs, Synology directories and zvols much later, by hand.

## Tests

```sh
infrastructure/base/truenas-csi/migration/tests/migration.test.sh
infrastructure/base/truenas-csi/migration/tests/flux-pause.test.sh
shellcheck -x infrastructure/base/truenas-csi/migration/*.sh
```
