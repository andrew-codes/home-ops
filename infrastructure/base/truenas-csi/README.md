# TrueNAS CSI driver

The official iXsystems driver ([`truenas/truenas-csi`](https://github.com/truenas/truenas-csi), `csi.truenas.io`) gives the cluster block volumes on TrueNAS over iSCSI. Each PVC becomes its own ZFS volume (zvol) under `fast/k8s`, with an iSCSI target, an initiator allow-list and a daily snapshot task. The driver creates all of it through the TrueNAS API.

Every PVC of the deployed workloads has moved off the Synology: the block volumes are on `truenas-iscsi`, and `home-assistant-config` is a static NFS volume on a fixed TrueNAS dataset (see [Moving a volume](#moving-a-volume)). The `nfs-provisioner` Kustomization and the `nfs` StorageClass were removed in the decommission change, so the Synology provisions nothing now. The 14 old PVs stay Released with `Retain` as frozen rollback copies, and the `alexa` claims were removed with the `nfs` class. `alexa` is not deployed, and its deployments need new storage before any redeploy.

## What this installs

| Piece                                                                                                          | Where                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| External snapshot controller and VolumeSnapshot CRDs (`external-snapshotter` v8.7.1)                           | [`../snapshot-controller`](../snapshot-controller), Kustomization `snapshot-controller`             |
| The driver, chart `truenas-csi` 1.4.0 with driver image `v1.4.0` and the sidecar tags overridden in its values | [`helm-release.yaml`](helm-release.yaml), Kustomization `truenas-csi`, namespace `truenas-csi`      |
| StorageClasses `truenas-iscsi` and `truenas-nfs`, VolumeSnapshotClass `truenas-snapshotclass`                  | Values of the HelmRelease                                                                           |
| The API key Secret `truenas` in `truenas-csi`                                                                  | Sealed by the seal generator, see [The API key](#the-api-key)                                       |
| `iscsi-lock-cleaner` DaemonSet, which removes a stale open-iscsi lock                                          | [`iscsi-lock-cleaner.yaml`](iscsi-lock-cleaner.yaml), see [A stale iSCSI lock](#a-stale-iscsi-lock) |

The StorageClass `truenas-iscsi` has these settings:

- The default StorageClass of the cluster once the driver is installed. The `nfs` class is not a default, so there is no clash.
- Protocol `iscsi`, formatted `ext4` on the node, in the pool `fast` under `k8s`. A volume is the zvol `fast/k8s/<pvc-name>`.
- Reclaim policy `Retain`. Deleting a PVC leaves the zvol and its target on TrueNAS, so a mistaken delete never reaches ZFS. A deliberate cleanup removes the orphan by hand.
- The zvol size equals the PVC request. The zvol is thick, so TrueNAS reserves the full size at creation. Add `sparse: "true"` in a new class to thin-provision. Online expansion is on. A volume cannot shrink.
- LZ4 compression and a 16K block size.
- `iscsi.initiators` allows only the node IQN `iqn.2026-12.family.smith-simms:k8s-main`. CHAP is off, because its secret would have to sit in the StorageClass.
- A daily snapshot task at 02:00, kept for 2 weeks. The retention is a first choice and is open for review.

The VolumeSnapshotClass uses deletion policy `Retain`, so a ZFS snapshot outlives its `VolumeSnapshot` object. Snapshots and clones are supported on iSCSI volumes. A snapshot of a mounted volume is crash-consistent, not application-consistent.

## Turn-on conditions

The Flux Kustomizations `snapshot-controller` and `truenas-csi` in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml) are on, and every moved volume depends on them. They shipped suspended. To rebuild the driver on a new cluster, or to turn it back on after suspending it, all of this must be true first:

1. The TrueNAS side and the node prerequisites below are done, and the API key is in 1Password.
2. The sealed Secret is committed.
3. `k8s-main` is the VM, it is stable, and its iSCSI initiator name is the one in the StorageClass.
4. The node reaches TrueNAS on TCP 443 and 3260.

## TrueNAS side (captain-run)

The playbook in [`apps/truenas`](../../../apps/truenas/README.md#kubernetes-volumes) does steps 1 and 6 and the NFS parts below (`OP_VAULT=<vault> yarn nx run truenas:deploy`, captain-run). Do the rest once in the TrueNAS UI or shell. Agent sessions never run them, in line with [`apps/truenas/AGENTS.md`](../../../apps/truenas/AGENTS.md). Never paste the API key into chat, a log or a file.

The `nx` commands on this page read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

1. **Parent dataset (playbook).** The play creates the filesystem dataset `fast/k8s` with LZ4, no share and no quota. Set a quota on it by hand only if the cluster should have a hard ceiling. `fast` is one mirror of two 2 TB SSDs, and thick zvols reserve their full size, so check that the volumes planned for it fit.
2. **iSCSI service and portal.** Start the iSCSI service and set it to start at boot. Under Shares, iSCSI, Portals, create one portal that listens on the NAS address and, for the storage network, on the storage address too, port 3260. Set `truenas.iscsiPortal` in [`helm-release.yaml`](helm-release.yaml) to the storage address (`192.168.20.1:3260`), which the storage-network flip (step 6 of [Moving iSCSI to the storage network](#moving-iscsi-to-the-storage-network)) makes; the NAS address stays in the API URL. Before that flip, `truenas.iscsiPortal` is the NAS address. The driver looks for that portal and does not create one. If no portal listens on the address it is given, volume creation fails with `no iSCSI portal listens on`. The driver creates the targets, extents and initiator groups itself. Leave the global base name at its default.
3. **API user and key.** Create a local user for the driver, for example `k8s-csi`, with no password login and no SSH access. Give it the Full Administrator privilege. Narrower roles do not cover dataset and snapshot deletion on 25.10 ([truenas-csi issue 12](https://github.com/truenas/truenas-csi/issues/12)). TrueNAS cannot scope a key to one dataset, so a leaked key can reach every pool. The `Retain` policy and the initiator allow-list limit the damage a mistaken PVC delete can do. Create an API key for that user under Credentials, API Keys. The key is shown once.
4. **1Password.** Add the key to the `truenas` item as the field `csi-api-key`. The same item already holds `ip`, `username` and `health-dir` for [`apps/truenas`](../../../apps/truenas/README.md).
5. **Reachability.** The driver pods need `wss://10.5.90.74:443`, and the node needs TCP 3260. The node and TrueNAS are on different subnets, so both cross the router. Check both from the node before the Kustomizations are on.
6. **Replication of `fast/k8s` (playbook).** The play creates `tank/replicas/fast-k8s` and a recursive replication task from `fast/k8s` to it, using the snapshots the driver creates (naming schema `auto-%Y-%m-%d_%H-%M`), daily at 03:00, with the destination keeping what the source keeps (`retention_policy` `SOURCE`, change it in `vars/replication.yml`). A task that already exists with the same source, target and schema is adopted, not duplicated. See [Backup caveat](#backup-caveat) for what this does and does not cover.

### NFS volumes (`truenas-nfs`)

For the `truenas-nfs` class (protocol `nfs`, `datasetPath: nfs`, one dataset and share per PVC under `fast/nfs`) the playbook does all of this: the NFS service with NFSv4 on and start at boot, the datasets `fast/nfs` and `tank/replicas/fast-nfs`, and the recursive replication of `fast/nfs` to `tank/replicas/fast-nfs` (same schema, schedule and retention as `fast/k8s`). The driver creates a per-volume snapshot task from the class `snapshot.*` parameters (`schedule`, `retention`, `retentionUnit`, `naming`, `recursive`) when `snapshot.schedule` is set, and removes it with the volume (confirmed in the driver source for iSCSI and NFS). The `truenas-nfs` class sets them like `truenas-iscsi` does. A volume whose class lacks `snapshot.schedule` is neither snapshotted nor replicated. The driver creates each volume's share, limited to the node by the class. The Home Assistant config is a fixed dataset, `fast/nfs/home-assistant-config`, with an NFS share for the node and an SMB share for the captain's TrueNAS user, also from the playbook; see the [apps/truenas README](../../../apps/truenas/README.md#kubernetes-volumes).

What stays manual:

1. Create the SMB user (the `truenas/username` user) and its SMB password in the web interface, if it does not exist. The play fails with a message when the user is missing.
2. If a firewall sits between the node and the NAS (the router), allow `k8s-main` to reach TCP 2049 on `10.5.90.74`. TrueNAS itself has no firewall.
3. Run the play and check the recap, then run the NFS canary.

## Node prerequisites (`k8s-main`)

The node plugin runs `iscsiadm` on the host, through `nsenter` into the mount namespace of PID 1. It does not bring its own initiator. The VM needs this before the first volume.

Apply and check it with the Ansible in [`resources/k8s`](../../../resources/k8s/README.md#iscsi-initiator). A fresh `provision` or `deploy` already includes it. On the running node:

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```sh
OP_VAULT=<vault> yarn nx run resource-k8s:iscsi          # install, load, set the initiator name and both timeouts, enable iscsid
OP_VAULT=<vault> yarn nx run resource-k8s:iscsi/verify   # read-only, PASS or FAIL per item
```

The run is idempotent and does not reboot the VM. The IQN is the variable `iscsi_initiator_name` in [`vars/iscsi.yml`](../../../resources/k8s/src/deployment/vars/iscsi.yml). It must stay equal to `iscsi.initiators` in [`helm-release.yaml`](helm-release.yaml); a unit test in `resources/k8s` fails when they differ. The list below is the reference for what the playbook does:

1. **Install `open-iscsi`**, so that `iscsiadm` and `iscsid` exist on the host. Enable and start `iscsid` (`systemctl enable --now iscsid`).
2. **Load the `iscsi_tcp` kernel module**, and load it at boot (a file in `/etc/modules-load.d/`).
3. **Fix the initiator name.** Write this line to `/etc/iscsi/initiatorname.iscsi`, then restart `iscsid`:

   ```text
   InitiatorName=iqn.2026-12.family.smith-simms:k8s-main
   ```

   The StorageClass allows only this IQN. If the VM is rebuilt, write the same name back. A different name is refused at login.

4. **Set both timeouts.** Set `node.session.timeo.replacement_timeout = 3600` in `/etc/iscsi/iscsid.conf`. Add the udev rule `/etc/udev/rules.d/99-iscsi-command-timeout.rules`, which gives each iSCSI disk a command timeout of 630. Without both, a node loses writes when TrueNAS is away for more than 2 or 3 minutes. [A TrueNAS reboot is not a pause](#a-truenas-reboot-is-not-a-pause) has the reason, and what the playbook does for volumes that are attached already.
5. **Reach TrueNAS** on TCP 3260 (iSCSI) and 443 (API) from the node.

The node plugin pod is privileged, runs with `hostPID`, and mounts `/dev`, `/lib/modules`, `/etc/iscsi`, `/var/lib/iscsi` and `/var/lib/kubelet` from the host. The namespace `truenas-csi` opts out of the restricted Pod Security profile for that reason.

## What block volumes cannot do

An iSCSI volume is a disk that one node mounts. These limits apply to every volume:

- **ReadWriteOnce.** The driver lists `ReadWriteMany` as a block mode, but it needs a cluster filesystem such as GFS2 or OCFS2, which this cluster does not have. Treat every volume as ReadWriteOnce. On a single node, several pods can still mount one volume, because ReadWriteOnce limits a volume to one node and not to one pod.
- **No network share.** The data is not reachable from another host. Copying files in or out needs a pod, for example `kubectl cp` or a Job with `rsync`.
- **A TrueNAS reboot is not a pause.** See [A TrueNAS reboot is not a pause](#a-truenas-reboot-is-not-a-pause) below.
- **`lost+found`.** A fresh ext4 volume has a `lost+found` directory in its root. An app that needs an empty directory must use a subdirectory.
- **Ownership.** The volume root belongs to root until kubelet applies the pod's `fsGroup`. There is no root squash and no NFS ownership mapping anymore.

### A TrueNAS reboot is not a pause

With NFS a `hard` mount stalls and resumes. With iSCSI two limits in the node's kernel end the wait, and both must outlast the outage. Their defaults do not outlast a TrueNAS update reboot. The PBS VM runs on the same TrueNAS.

| Limit                                                                         | Default                  | Set here                                                 | When it passes                                                            |
| ----------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------- |
| **Session.** `node.session.timeo.replacement_timeout` of open-iscsi           | 120 seconds              | 3600 seconds (`iscsi_replacement_timeout`)               | The kernel gives up on the lost session and fails all pending I/O.        |
| **Command.** Six times the `timeout` of the SCSI disk (one try, five retries) | 6 x 30 = **180 seconds** | 6 x 630 = **3780 seconds** (`iscsi_command_timeout` 630) | The session comes back, but a write that was in flight at the drop fails. |

Either way ext4 can abort its journal and stop writing, and the volume must be unmounted and mounted again, with a filesystem check. The node Ansible sets both values from [`vars/iscsi.yml`](../../../resources/k8s/src/deployment/vars/iscsi.yml).

- **Why the command limit matters.** On every new session TrueNAS answers the first command to a disk with "power on, reset, or bus device reset occurred". That is normal and the kernel sends the command again, but only while the command is younger than its limit. The clock keeps running while the session is down. With the default of 30 the limit is 3 minutes. A write in flight at the drop then fails at the reconnect, even when the session limit has not passed. On 2026-12-15 this broke at least two of the five volumes that needed a repair. Their sessions had waited 42 minutes of the hour, and the kernel logged `timing out command, waited 180s` at the reconnect. A cache flush gets double the limit, so a quiet volume can survive 6 minutes.
- **Where the session limit applies.** The node plugin creates a session with `iscsiadm -m node --op new` and a login. A new node record copies its `node.*` values from `iscsid.conf` at that moment, so volumes attached after the change get the new timeout. A node record that exists already keeps its old value, and a running session keeps what it logged in with. The playbook therefore also runs `iscsiadm -m node -o update` on the existing records and writes the value to `/sys/class/iscsi_session/session*/recovery_tmo` of live sessions.
- **Where the command limit applies.** open-iscsi has no setting for it. The udev rule `/etc/udev/rules.d/99-iscsi-command-timeout.rules` sets it on each iSCSI disk as it appears, before the volume is mounted. The playbook writes it to the disks that are attached already. The VM's own disks keep the default of 30.
- **Applying them interrupts nothing.** Both writes take effect at once, log nothing out and do not restart `iscsid`, so a mounted volume sees no pause. `yarn nx run resource-k8s:iscsi/verify` checks the saved settings, every live session and every attached disk.
- **Why one hour.** It covers an update reboot with margin and a long outage, and it is still finite. A value close to infinity (an NFS `hard` mount waits forever) gives no signal at all when TrueNAS is gone for good, and it blocks node shutdown, drain and `umount` for that long.
- **Why 630.** Six times the value must stay above the session limit plus the seconds it takes to notice the drop and log in again. A unit test in `resources/k8s` checks it, so change the two together.
- **What 630 costs.** TrueNAS can keep the connection alive and still not answer a command. The kernel aborts such a command only after two or three timer periods, because it pings TrueNAS first and starts the timer again. That is 21 to 31 minutes, and it was 60 to 90 seconds with the default. The kernel can then send the command up to five more times, so an app can hang for two hours or more. With the default it was about 6 to 9 minutes. These figures come from the kernel source and are not tested.
- **The noop settings stay at the open-iscsi defaults** (`noop_out_interval` 5, `noop_out_timeout` 5). They decide how fast a dead connection is noticed, about 10 seconds. The session limit starts then, so lengthening them would only delay the start of the wait.
- **Discards keep the 180 seconds.** The kernel gives `fstrim` a fixed timeout, so a trim in flight during a longer outage fails. That comes from the kernel source and is not tested. No file data depends on it, and the volumes are not mounted with `discard`.

The trade-off: during a TrueNAS outage, pods that write to a block volume **hang** instead of failing. Their writes block in uninterruptible sleep and probes may time out. A liveness restart does not help, because the volume is still gone. In return the filesystem stays read-write and the pod continues where it was when TrueNAS answers again, like an NFS hard mount. If TrueNAS is down for longer than the hour, the session fails as before, so a longer planned outage needs the pods scaled down first. While the session is stuck, a pod on the volume can hang in `Terminating` until the session recovers or the timeout passes.

Check the live values on the node, 3600 for every session and 630 for every disk:

```sh
grep . /sys/class/iscsi_session/session*/recovery_tmo
grep . /sys/class/iscsi_session/session*/device/target*/*:*/timeout
```

After an outage, look in the node's kernel log for volumes that lost writes. `/proc/mounts` does not show them: it can still say `rw` for a filesystem that has stopped writing. In VictoriaLogs (Grafana, or `gcx` as in [AGENTS.md](../../../AGENTS.md#troubleshooting-with-gcx)):

```text
hostname:=k8s-node app_name:=kernel ("timing out command" or "I/O error" or "Aborting journal")
```

Use the `timestamp` field of those lines. When the log database was down as well, they arrive late and `_time` is the time of arrival.

The [outage test](#outage-test) proves the wait, but it cuts every volume off from TrueNAS. Do not make it a routine check: run it before the cluster carries production volumes, or in a maintenance window the captain has approved.

### Current volumes that the limits affect

This list comes from the manifests in `deployments/`, which are the source for current access modes and sizes. Every PVC is `ReadWriteOnce` on `truenas-iscsi`, except `home-assistant-config`, a static `ReadWriteMany` NFS volume. Every workload runs one replica on one node. One volume is mounted by more than one workload, `home-assistant-config`, and it is the only exception.

| Volume                                                                                                             | Why it needs care                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `home-assistant-config`                                                                                            | The Deployment `home-assistant` and the one-off migrate Job mount it. It is a static NFS volume with `ReadWriteMany`, so several workloads can share it. The TrueNAS share still allows only the configured node (`truenas_hac_nfs_hosts` in [`vars/home-assistant-config.yml`](../../../apps/truenas/src/deploy/vars/home-assistant-config.yml)), so moving a workload to another node needs that list changed first. The play reports a changed host list on an existing share as drift and does not rewrite the share, so edit the share on TrueNAS as well. The one-off Job `home-assistant-db/migrate-job.yaml` also mounts it, read-only and pinned to the control-plane node. It is applied by hand and not part of any Kustomization. |
| `asset-catalog-data` (500Gi), `couch-colors-data` (10Gi), `remodel-gallery-captures` (50Gi)                        | Read-only in the pod, and filled by hand. A block volume has no share to copy to, so a refill needs a pod. Thick zvols reserve their full size on a pool of about 1.8 TiB. The sizes are the right-sized ones the [migration](migration/README.md) applied.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `zwave`, `mqtt-data`, `ps5-config`, `golinks-data`, `homebox-data`, `couch-colors-votes`, `control4-licenses-data` | Written by one pod each. ReadWriteOnce fits. Check the file ownership after any restore or copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `victoria-metrics-data`, `victoria-logs-data`, `grafana`                                                           | ReadWriteOnce (Grafana is set in its chart values).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Not in this table: the Home Assistant PostgreSQL volume uses `truenas-iscsi` (`deployments/base/home-assistant-db/statefulset.yaml`). The old local PV stays in `pv.yaml` as the rollback copy. The `piper-data-pvc` and `whisper-data-pvc` claims that `deployments/production/alexa` used were removed with the `nfs` class. `alexa` is not deployed, and its deployments need new storage before any redeploy. The Home Assistant backups mount is a static NFS mount of a share on `tank` and is not a Kubernetes volume. It stays as it is.

## A stale iSCSI lock

After the node restarts, a pod can stay without its volume until a person acts. Pods that existed before the restart show status `Unknown` (`0/1`); pods created afterwards show `ContainerCreating`. open-iscsi takes its lock by linking `/run/lock/iscsi/lock` to `lock.write` and frees it by deleting `lock.write`. The lock records no owner. The driver ends `iscsiadm` with SIGKILL when it runs past its limit, for example while the node's disk stalls during the first seconds of attaching 15 volumes. The killed `iscsiadm` never frees the lock, and every call that lists, creates, updates or deletes a node record, or logs in, then blocks until the next reboot. Listing sessions, logging out and rescanning still work. In a lab with the real driver, a stall of 15 seconds during the attach left 0 of 15 volumes attached.

The `iscsi-lock-cleaner` DaemonSet removes `lock.write` once it is more than 60 seconds old, checking every 10 seconds. A normal hold lasts milliseconds and the driver's longest limit is 30 seconds. Its age comes from the file's ctime, because linking does not change mtime. With the cleaner running, the same stall ended with all 15 volumes attached after 72 to 84 seconds and nobody touching the node. A holder that is alive but frozen for over a minute could see a second call write records at once, which is why the limit is 60 seconds and not lower.

Signs of the problem:

- A pod event `failed to create the iSCSI node record` or `failed to connect to iSCSI target`, and `failed to list iSCSI sessions` or `lock discovery DB` in the `csi-node` logs.
- The cleaner's log line after it acted: `removed /run/lock/iscsi/lock.write, taken <UTC time> and never released`. Read it with `kubectl logs -n truenas-csi -l app.kubernetes.io/name=iscsi-lock-cleaner`.

Manual fix, when the cleaner is not running: delete `/run/lock/iscsi/lock.write` on the node. Kubelet retries the volumes by itself.

The test in [`iscsi.test.ts`](../../../resources/k8s/src/deployment/playbooks/__tests__/iscsi.test.ts) runs the manifest's own script and checks, for every age from 0 to 120 seconds, that a lock of 60 seconds or less stays and an older one goes.

## NFS volumes (`truenas-nfs`)

The class `truenas-nfs` gives dynamic ReadWriteMany volumes served by TrueNAS, so a new volume needs neither the Synology nor the `nfs-subdir-external-provisioner`. Each PVC becomes its own dataset `fast/nfs/<pv name>` with its own NFS share, created by the driver. It is not the default class. Settings, in [`helm-release.yaml`](helm-release.yaml):

- Reclaim policy `Retain`, expansion on, mount options `hard` and `nfsvers=4.1`. The node needs no extra package for NFS (it mounts NFS today).
- `nfs.hosts: 10.2.0.144` limits the share to the `k8s-main` node. It is a host and not a `/32` network, because TrueNAS 27 rejects a `/32` network as a duplicate.
- `nfs.rootSquash: "false"` is `no_root_squash`: numeric ownership is kept, as with the iSCSI volumes, and a pod `fsGroup` can own the volume root. The default `mapall root:wheel` would map every uid to root. The host allow-list is the protection.
- The `snapshot.*` parameters are the same as in `truenas-iscsi`: the driver creates a snapshot task for every volume from them (daily 02:00, kept two weeks, not recursive), and the replication of `fast/nfs` carries those snapshots. A class without `snapshot.schedule` is neither snapshotted nor replicated.

Parameters are immutable once a class exists. `home-assistant-config` does not use this class: it needs a stable dataset path for an SMB share, so it is a static PV on the fixed dataset `fast/nfs/home-assistant-config`.

Do this, in order, before the first volume of this class:

1. TrueNAS side: run the TrueNAS playbook (`OP_VAULT=<vault> yarn nx run truenas:deploy`, see [`apps/truenas`](../../../apps/truenas/README.md)). It enables the NFS service with NFSv4, creates the parent dataset `fast/nfs` and the replica target, and the replication task `fast/nfs` to `tank/replicas/fast-nfs`. It needs nothing from this change.
2. Check that the node reaches TrueNAS on TCP 2049 (the router between them is not managed by the play).
3. Flux adds the class from `main`. Wait for the `truenas-csi` Kustomization to be Ready.
4. Run the canary, with the TrueNAS check:

   ```sh
   TRUENAS_SSH="$(op read op://home-ops/truenas/username)@10.5.90.74" infrastructure/base/truenas-csi/nfs-canary.sh
   ```

   The login is the `username` field of the `truenas` item in 1Password, the one [`apps/truenas`](../../../apps/truenas/README.md) logs in with. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first. If TrueNAS refuses the login, the canary stops before it creates anything.

   It binds a ReadWriteMany PVC, shares it between two pods, checks ownership and the live mount options, expands it online, checks that TrueNAS has a snapshot task for the new dataset, and that the dataset stays after the PVC is deleted. Remove the orphan dataset it prints on TrueNAS by hand.

## Backup caveat

The replication task copies the zvols to `tank/replicas/fast-k8s` as ZFS volumes. That is a local backup on a second pool. The existing Backblaze cloud sync task for `tank/replicas` uploads files, and a zvol has no files in it, so the cloud sync does not upload these copies. Offsite backup of the block volumes goes through Velero with CSI snapshots to Backblaze B2, and the Home Assistant database through a nightly `pg_dump` to the offsite-synced NFS share. See [`../velero`](../velero/README.md). Git configures Velero as on, with no suspend line, and every in-scope volume is on `truenas-iscsi`. A read-only check on 2026-12-14 found the `velero` Kustomization and HelmRelease Ready and not suspended, the Backblaze backup location Available, and every DataUpload Completed, including those of the `velero-offsite` backups, with none failed or canceled. To confirm that data reached the bucket, check for Completed DataUploads, not only a Completed Backup.

## TLS

The driver connects with `wss://10.5.90.74` and skips certificate verification (`truenas.insecureSkipTLS: true`). The certificate TrueNAS ships with is self-signed and issued for `localhost` only. A CA bundle cannot make it verify against the IP, so `truenas.caBundle` does not help. The connection stays on the LAN.

To verify the certificate, issue one for `10.5.90.74` in TrueNAS under Credentials, Certificates. Then set `insecureSkipTLS` to `false` and put its CA in `truenas.caBundle`. With verification on and a certificate that does not match, the pods stay un-Ready with no obvious error.

Use the IP and not `nas.smith-simms.family`. That name resolves to the tailnet gateway, not to the NAS.

## The API key

The key is never in this repo. The chart reads it from the Secret `truenas`, key `csi-api-key`, in the `truenas-csi` namespace (`truenas.existingSecret` and `truenas.existingSecretKey`). The seal generator builds that Secret from the 1Password field `csi-api-key` on the `truenas` item:

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```sh
OP_VAULT=<vault that holds the truenas item> yarn nx g @ha/secrets:seal production
```

The command writes `infrastructure/production/truenas-csi/truenas-sealed.yaml` and lists it in that directory's `kustomization.yaml`. The Secret belongs to the `truenas-csi` Kustomization and not to the shared `secrets` one, because the namespace does not exist before this Kustomization creates it. The run seals every secret in the list, and it fails when a field is missing, so create the 1Password field first.

The driver reads the key only at startup. After the key changes, restart the pods:

```sh
kubectl -n truenas-csi rollout restart deployment/truenas-csi-controller
kubectl -n truenas-csi rollout restart daemonset/truenas-csi-node
```

## First run

Prove the whole path with a canary after a change to the driver, the node or TrueNAS:

1. In a scratch namespace, create a PVC on `truenas-iscsi` and a pod that writes a file as a non-root user with an `fsGroup`.
2. On TrueNAS, check that the zvol `fast/k8s/pvc-<uid>` exists with the right size, and that its target allows only the node IQN.
3. Check on the node that `iscsiadm -m session` shows the session, and inside the pod that the mount works and the ownership is right.
4. Expand the PVC online, then take a `VolumeSnapshot` and restore a clone from it.
5. Restart the pod, and check that the volume comes back. After a change to the node or its iSCSI setup, also restart the node in a planned window and check the volume again: it is the only node, so the restart stops every service.
6. Delete the PVC. The zvol must stay, because of `Retain`: check it on TrueNAS.
7. Delete the restored clone first, so the source is never deleted while the clone still depends on its snapshot. Set the reclaim policy of the clone's PV to `Delete`, then delete its PVC. The driver removes its zvol and target. Check on TrueNAS that the clone's zvol is gone and that no iSCSI extent or target for it remains. The order matters: the driver deletes a source recursively, which in TrueNAS 27.0 also destroys its clones, so an idle clone would go with the source unnoticed.
8. Delete the `VolumeSnapshot`, then its `VolumeSnapshotContent`: the snapshot class keeps both with `Retain`, and the content cannot go while the snapshot object exists. Then set the reclaim policy of the source PV, which step 6 released, to `Delete`, so the driver deletes its zvol and target. The ZFS snapshot belongs to the source zvol and goes with it. Check on TrueNAS that the source's zvol, its snapshot, its iSCSI extent and its target are gone.

The controller and node pods crash-loop while TrueNAS is unreachable, and they recover on their own when it answers.

### Outage test

Run this with a canary PVC before the cluster carries production volumes, or in a maintenance window the captain has approved. It is not a routine check, because it cuts every iSCSI volume of the node off from TrueNAS for 7 minutes. NFS and the other clients of TrueNAS keep working. Captain-run only.

`yarn nx run resource-k8s:iscsi/verify` must pass first. Do not run the test on a node that fails it. The test would break the volumes that the timeouts protect.

The test proves both [limits](#a-truenas-reboot-is-not-a-pause):

- A pod writes a timestamp every 3 seconds. Four loops in it also overwrite a file each with direct I/O, so that writes are in flight when the connection drops. Without those loops the test can pass on a node that loses the writes of a busy volume.
- The node drops its own packets to TCP 3260 for 7 minutes. That is longer than both default limits, also for a cache flush (6 minutes), so the test fails on a node without the timeouts.
- The script passes only when the pod saw the outage, the writes resumed, the pod was not restarted and the node's kernel logged no failed write on any volume. It reads the kernel log because the pod cannot tell: the kernel can lose a buffered write and the app carries on.

Do not replace the dropped packets with a stop of the iSCSI service on TrueNAS. A clean stop finishes the writes in flight first, so no old write waits for the reconnect. In a lab with the node's kernel that version passed on a node without the timeouts.

The script needs `kubectl` for the cluster and SSH to the node as root. `OUTAGE_SECONDS` defaults to 420. The outage runs as a unit on the node, which removes the firewall rule when the time is over, also when the script or the SSH connection is gone. An exit trap ends it early if the script is interrupted.

```sh
#!/usr/bin/env bash
# Usage: NODE_SSH=root@<k8s/ip> ./outage-test.sh
set -euo pipefail

NS=iscsi-outage-canary
OUTAGE_SECONDS="${OUTAGE_SECONDS:-420}"
RECOVERY_SECONDS="${RECOVERY_SECONDS:-300}"
: "${NODE_SSH:?set NODE_SSH, for example root@<k8s/ip>}"

RULE="OUTPUT -p tcp --dport 3260 -j DROP"
start_outage() {
  ssh "$NODE_SSH" "systemd-run --quiet --collect --unit=iscsi-outage --property='ExecStopPost=iptables -w -D $RULE' sh -c 'iptables -w -I $RULE && sleep $OUTAGE_SECONDS'"
}
end_outage() { ssh "$NODE_SSH" systemctl stop iscsi-outage 2>/dev/null || true; }
trap end_outage EXIT
kc() { kubectl -n "$NS" "$@"; }

kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -n "$NS" -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ticks
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: truenas-iscsi
  resources:
    requests:
      storage: 1Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: ticker
spec:
  restartPolicy: Always
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
  containers:
    - name: ticker
      image: busybox:1.37
      command:
        - sh
        - -c
        - |
          for i in 1 2 3 4; do
            while dd if=/dev/zero of=/data/pages-$i bs=64k count=256 conv=notrunc oflag=direct 2>/dev/null; do :; done &
          done
          while true; do date +%s >> /data/ticks && sync; sleep 3; done
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: ticks
EOF
kc wait --for=condition=Ready pod/ticker --timeout=300s

uid_before=$(kc get pod ticker -o jsonpath='{.metadata.uid}')
echo "Warm up: 15 seconds of writes"
sleep 15
ticks_before=$(kc exec ticker -- wc -l /data/ticks | awk '{print $1}')

echo "Dropping the node's iSCSI packets for ${OUTAGE_SECONDS}s"
started=$(ssh "$NODE_SSH" date +%s)
start_outage
sleep "$OUTAGE_SECONDS"
end_outage
echo "The packets pass again"
restored=$(date +%s)

echo "Waiting up to ${RECOVERY_SECONDS}s for a write after the outage"
resumed=no
for _ in $(seq $((RECOVERY_SECONDS / 5))); do
  last=$(kc exec ticker -- tail -n 1 /data/ticks 2>/dev/null || echo 0)
  if [ "${last:-0}" -ge "$restored" ]; then resumed=yes; break; fi
  sleep 5
done
sleep 30 # the other volumes of the node reconnect within a few seconds

kernel_log=$(ssh "$NODE_SSH" journalctl -k -o cat --since "@$started")
failed=$(grep -E 'timing out command|I/O error|Aborting journal' <<<"$kernel_log" || true)
restarts=$(kc get pod ticker -o jsonpath='{.status.containerStatuses[0].restartCount}')
uid_after=$(kc get pod ticker -o jsonpath='{.metadata.uid}')
gap=$(kc exec ticker -- awk 'NR>1{d=$1-p; if(d>m)m=d} {p=$1} END{print m+0}' /data/ticks || echo 0)

echo
echo "writes resumed:      $resumed"
echo "failed writes, all volumes of the node (want none):"
echo "${failed:-none}"
echo "container restarts:  $restarts (want 0)"
echo "pod replaced:        $([ "$uid_before" = "$uid_after" ] && echo no || echo yes) (want no)"
echo "longest write gap:   ${gap}s (want the ${OUTAGE_SECONDS}s outage plus a few seconds)"
echo "ticks before/after:  $ticks_before / $(kc exec ticker -- wc -l /data/ticks | awk '{print $1}')"

if [ "$resumed" != yes ] || [ -n "$failed" ] || [ "$restarts" != 0 ] || [ "$uid_before" != "$uid_after" ]; then
  echo "FAIL: see the values above"
  exit 1
elif [ "$gap" -lt $((OUTAGE_SECONDS - 10)) ]; then
  echo "FAIL: the outage did not reach the pod, so this run proves nothing"
  exit 1
fi
echo "PASS: the volumes rode out the outage"
```

Afterwards set the reclaim policy of its PV to `Delete` as in step 8 of the first run, then delete the namespace, so the driver removes the zvol and its target. Check on TrueNAS that they are gone. If the test fails, the session or the disk did not get its value: run `yarn nx run resource-k8s:iscsi/verify`, which names the one that is wrong.

## Moving iSCSI to the storage network

iSCSI moves from the flat network to its own: VLAN 20, `192.168.20.0/29`, the NAS at `192.168.20.1`, `k8s-main` at `192.168.20.2`, no gateway. The reason is that the node and the NAS share one L2 network, so a UniFi firewall rule cannot filter port 3260. The pieces are [apps/unifi](../../../apps/unifi/README.md) (VLAN and ports), [apps/pve](../../../apps/pve/README.md#12-storage-bridge-tasksstorage-bridgeyml) (the bridge), [apps/truenas](../../../apps/truenas/README.md#storage-network) (NAS address and portal) and [resources/k8s](../../../resources/k8s/README.md#storage-network) (the node's NIC). This page is the part that moves the volumes.

**Cabled, and cut over.** On 2026-12-15 the captain cabled the NAS's second port and the spare port on pve-next. Both sit on the same USW Flex Mini switch, and their switch ports are listed in [`ports.json`](../../../apps/unifi/src/storage/ports.json). Git cannot show the cabling, so `ports.json` and a live link check are the only record. The second cable stays in, so before the second port's address changes, pull that cable first and put it back after the address is set (see [Before the second cable](#before-the-second-cable)). The cutover has run: every iSCSI attachment uses the storage portal, and the old address is off the portal. The NFS volume `home-assistant-config` is not part of it. `portal-cutover.sh` still refuses every phase but `status` (exit 2, `PAUSED`) until the captain sets `STORAGE_LINKS_CABLED=confirmed`. Today everything is on a 1G switch, so expect 1G until the rack install; a 2.5G port on that host would cap the link at 2.5G.

**The NAS main port keeps a fixed address before any second cable goes in.** See [Before the second cable](#before-the-second-cable). This is not optional: it is the rule the 2026-12-15 outage broke.

**The node must be ready for a dropped connection.** Run `yarn nx run resource-k8s:iscsi/verify` before step 1, and do not start while it fails. Without the [command limit](#a-truenas-reboot-is-not-a-pause) it checks, a drop of more than 3 minutes can break volumes.

**The portal flip is a separate pull request.** It sets `truenas.iscsiPortal` in [`helm-release.yaml`](helm-release.yaml) to the storage address, which the portal must listen on first. Without that, creating a volume fails, and a volume attached after its pod restarts gets an address the node cannot log in to. Merging it restarts the driver pods, because the chart checksums the config that holds `iscsiPortal`. From the merge on, any workload pod that is recreated attaches through the storage address, so it can attach before step 7's canary has run. The flip is opened at step 6, when the cabling is confirmed and the portal is proven to listen on both addresses.

Why the order is add, move, remove: a volume's session is made at attach time, to the portal the controller was started with, and a VolumeAttachment keeps its old portal even across a node reboot. A volume only moves when its attachment is recreated, which means its workload stops. So the old address stays up until every attachment has moved.

The `nx` commands in the table read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first. The `unifi` commands also need `UNIFI_TLS_FINGERPRINT`, [read on the router](../../../apps/unifi/README.md#the-fingerprint-is-required).

| Step | Needs the cable | What                                                                                                                                                                                      | How                                                                                                                                                                                                                                                                                                |
| ---- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | No              | VLAN 20 network in UniFi                                                                                                                                                                  | `UNIFI_STORAGE=apply yarn nx run unifi:storage-apply` (no port assignment yet)                                                                                                                                                                                                                     |
| 2    | No              | Bridge on pve-next, NIC on the VM, address on the VM                                                                                                                                      | `yarn nx run pve:deploy-storage`, `yarn nx run resource-k8s:vm-apply`, `yarn nx run resource-k8s:storage-network`                                                                                                                                                                                  |
| 3    | No              | Address on the NAS NIC                                                                                                                                                                    | `TRUENAS_STORAGE_NETWORK=apply yarn nx run truenas:deploy`                                                                                                                                                                                                                                         |
| 4    | No              | Plug the cables in. Confirm the links                                                                                                                                                     | `yarn nx run truenas:storage-verify`, `yarn nx run pve:verify-storage`, `STORAGE_LINKS_CABLED=confirmed yarn nx run unifi:storage-verify`                                                                                                                                                          |
| 5    | Yes             | Assign the ports to VLAN 20 in UniFi, then let the portal and targets serve both addresses                                                                                                | `STORAGE_LINKS_CABLED=confirmed UNIFI_STORAGE=apply yarn nx run unifi:storage-apply`, then `TRUENAS_ISCSI_PATH=both TRUENAS_ISCSI_EXPOSURE=apply STORAGE_LINKS_CABLED=confirmed yarn nx run truenas:deploy`, then `STORAGE_LINKS_CABLED=confirmed yarn nx run resource-k8s:storage-network/verify` |
| 6    | Yes             | Open and merge the flip pull request. Its merge restarts the driver pods, which read the new portal; a workload pod recreated after it attaches through the storage address before step 7 | `portal-cutover.sh preflight` after Flux has applied it                                                                                                                                                                                                                                            |
| 7    | Yes             | Run the canary (the merge already restarted the controller; restart it only if the merge did not roll it)                                                                                 | `portal-cutover.sh restart-controller`, `portal-cutover.sh canary`                                                                                                                                                                                                                                 |
| 8    | Yes             | Recycle each unit, in waves                                                                                                                                                               | `portal-cutover.sh recycle <unit>`, then `portal-cutover.sh verify`                                                                                                                                                                                                                                |
| 9    | Yes             | Remove the old address from the portal and the targets                                                                                                                                    | `TRUENAS_ISCSI_PATH=storage TRUENAS_ISCSI_EXPOSURE=apply STORAGE_LINKS_CABLED=confirmed yarn nx run truenas:deploy`, then `TRUENAS_ISCSI_PATH=storage STORAGE_LINKS_CABLED=confirmed yarn nx run truenas:storage-verify` and `yarn nx run resource-k8s:iscsi/verify` with the same two variables   |
| 10   | Yes             | Firewall rule that lets only `k8s-main` reach 3260 on the old address, or none                                                                                                            | Not managed here. Out of scope of this change                                                                                                                                                                                                                                                      |

[`migration/portal-cutover.sh`](migration/portal-cutover.sh) is captain-run and follows the conventions of the volume migration scripts (`PASS` or `FAIL` per check, `--dry-run`, `--yes`, restartable). Agent sessions never run it.

- `status` is read-only and needs no cable: where each attachment points.
- `preflight` runs after the flip is applied and checks that the HelmRelease has the new portal, the CSI pods are ready, and, from a pod on the node's own network, that `k8s-main` reaches both `192.168.20.1:3260` and the old portal. With `TRUENAS_SSH` it also checks the portal's listen list. It needs both listeners to answer before the old address is removed (step 9); it is a pre-cutover check, not the post-cutover one.
- `restart-controller` restarts the controller Deployment so it reads the new portal. The flip's merge already rolls the controller and node pods, through the chart's config checksum, so run this only when they were not rolled. Running volumes keep their sessions.
- `canary` creates a 1Gi PVC and a pod in `portal-canary`, checks the new attachment uses `192.168.20.1:3260` and that the pod can write, and removes the namespace. It leaves a marker the recycle needs. Its zvol stays on TrueNAS (`Retain`): remove it by hand.
- `recycle <unit>|all` takes the units of [`volumes.sh`](migration/volumes.sh) that are on `truenas-iscsi` (all but `home-assistant-config`, which is an NFS PV). For each unit: suspend `default` and its Flux Kustomization (and HelmRelease or operator), scale it to 0, wait until no pod and not the node holds the volume, delete a leftover VolumeAttachment, scale back to the saved replicas, resume Flux, and check the new attachment's portal. `default` applies the other Kustomizations and undoes their suspend, so it has to stop too, and changes in `clusters/production` wait until it is back. A trap puts the replicas and Flux back if the script is interrupted or a step fails. Run the units one at a time first (`remodel-gallery-captures` is the smallest), then `all`. Each takes a few minutes of downtime for that workload only. Order it the way [`migration/README.md`](migration/README.md#order) does, and do the database after Home Assistant is stopped (the script stops Home Assistant first for that unit).
- `verify` lists every iSCSI attachment of the driver and fails on any still on another portal. It is the post-cutover check, run after the recycle.

What is not touched: the PV objects. `volumeAttributes.targetPortal` on the existing PVs stays at `10.5.90.74:3260`. It is immutable and cosmetic: the node plugin logs in to the portal in the publish context, which the controller sets. A volume created after the flip gets the new value.

**Rollback.** Before step 9, revert the flip pull request (`iscsiPortal` back to `10.5.90.74:3260`). The revert rolls the driver pods again through the chart checksum, so the controller reads the old portal without a restart. Only workloads attached through the storage address need to move back, and the script needs its two addresses swapped for that: run `portal-cutover.sh` with `STORAGE_PORTAL=10.5.90.74:3260 OLD_PORTAL=192.168.20.1:3260`. Its restart step then accepts the reverted HelmRelease, and its recycle step moves each unit still on the storage address back to the old one. The old address still serves them until then. After step 9, run `TRUENAS_ISCSI_PATH=both` first to bring the old address back. If the storage link is down, run `TRUENAS_ISCSI_PATH=mgmt` instead, because `both` needs the link. When no session uses the storage address any more, `TRUENAS_ISCSI_PATH=mgmt` closes it; the play refuses that earlier. A `truenas:deploy` without a path still means `storage`, so after a rollback that stays, change that default ([apps/truenas](../../../apps/truenas/README.md#storage-network)). If a recycle stops half way, the trap restores the replicas and resumes Flux; check with `portal-cutover.sh status`. If the computer that ran it went down, the trap did not run. Then start the app and resume `default` by hand, as in step 3 of [If an app has an empty volume, or its zvol is gone](../../../resources/k8s/README.md#if-an-app-has-an-empty-volume-or-its-zvol-is-gone).

Confirmed by the cutover on the cluster: every iSCSI attachment moved to the storage portal, so the controller read `truenas.iscsiPortal` after the merge rolled its pod, with no separate restart. Not recorded: the time each recycle takes (an estimate: 2 to 5 minutes, and [both outage limits](#a-truenas-reboot-is-not-a-pause) are longer than an hour, so a reload stalls rather than fails).

### Before the second cable

Nothing in this section is run by an agent. Each step is the captain's, on the NAS web page or at the switch.

1. **The second cable is already in.** Pull it before the order table's step 3 changes the second port's address, and put it back after that step, before the order table's step 4. "Step 3" and "step 4" in this list mean the order table above, not the numbers of this list.
2. **Give the NAS's main port a saved fixed address, with its gateway and DNS servers, before the second port is cabled.** On the NAS web page, Network, edit the main port, turn DHCP off, enter the main address (its value is `truenas/ip` in 1Password) with its existing mask, the gateway, and the DNS servers in use. Save.
3. **Give the second port its storage address before its cable goes in.** The order table's step 3 does this (`192.168.20.1/29`, no gateway, no DHCP).
4. **Then cable the second port.** The order table's step 4.

**Why.** With no saved network settings, TrueNAS asks the router for an address on every cabled port. On 2026-12-15 the NAS's second port was cabled on the same network as the main port, and the main port lost its address: the NAS moved to another address and the cluster lost iSCSI and NFS until the main address was restored. The likeliest cause is the two ports asking the router for addresses on the same network, which is inferred from the readings and not seen directly. A fixed address on the main port is what stops the router from handing one out.

### Checking the storage addresses are separate

The captain runs the ARP probes below in their own terminal, never from a crew shell. Run them on a Linux machine on the main network; the first mate's host works, and its main interface is `eth0`. Run them as root. On firstmate-vm, `deploy` installs `arping` (the `iputils-arping` package), so there is nothing to install by hand; `command -v arping` there needs no root.

`arping` sends ARP requests straight out of the interface, so the answer comes from whichever port holds the address on the main network's broadcast domain, whatever the router does. Every reply line names the hardware address that answered in square brackets. List every one. `-b` keeps every request a broadcast, so the first reply does not switch later requests to unicast and hide another port's answer.

**Run 1, before the storage ports are assigned**, with the NAS's second cable in and its storage address set:

```
arping -b -c 3 -w 5 -I eth0 <nas-storage-address>
```

The NAS's second port must answer, with the hardware address listed as `expectedMacs` in [`ports.json`](../../../apps/unifi/src/storage/ports.json). If it does not answer, this check proves nothing, so stop and find out why before the assignment.

**Run 2, after the storage ports are assigned**:

```
arping -b -c 3 -w 5 -I eth0 <nas-storage-address>
arping -b -c 3 -w 5 -I eth0 <node-storage-address>
```

Neither address may answer with the NAS's second-port hardware address, or with the cluster VM's storage NIC address (`storage_nic_mac` in [`vars/storage-network.yml`](../../../resources/k8s/src/deployment/vars/storage-network.yml)). An answer from the NAS's main port is harmless. The spare port on pve-next has no address, so it never answers and is not part of this check.

Use the storage addresses from this section and the Kubernetes storage network section (the NAS at `.1` and the cluster VM at `.2` of the storage subnet), never the main-network ones.

### What is cabled now, and how to recognize a moved address

| Port on the NAS                      | Cable                       | Switch port                                                                        |
| ------------------------------------ | --------------------------- | ---------------------------------------------------------------------------------- |
| Main port (carries the main address) | Yes, on its existing switch | Not in `ports.json`; do not change it                                              |
| Second port (storage, VLAN 20)       | Yes, from 2026-12-15        | The `nas-nic2` entry in [`ports.json`](../../../apps/unifi/src/storage/ports.json) |

A moved address shows as:

- the truenas-csi controller and node pods in `CrashLoopBackOff`, with the controller's log saying it cannot reach the NAS address;
- the router's name for the NAS pointing at an address other than the main address;
- the NAS web page answering at a different address, with the main address silent.

Check from a machine on the main network: the main address should answer ping and open the NAS web page. If it does not, look at the router's client list for the NAS's name and the address it holds. Two different hardware addresses on the NAS's name is the sign that both ports are asking for an address.

### Recovering a moved address

1. Unplug the second port's cable if it is still in. If the main address comes back when the cable is out, the second port was the cause.
2. Put the main address back as a fixed address on the main port, with the gateway and DNS servers (see step 2 of [Before the second cable](#before-the-second-cable)).
3. In TrueNAS, set the test timer on the Network page to 600 seconds before pressing Test Changes. The default of 60 seconds undid each save before the page could be saved again on 2026-12-15, so the timer must be long enough to open the page at the address and press Save Changes. Save asks once more.
4. If the page cannot be reached at its usual address, open it at the address the NAS currently answers on, and save both port forms there. Then run the commit from the Shell in the background, so a frozen page does not stop it: `nohup midclt call interface.commit '{"rollback": false}' &`. Run it only after the fixed address is saved on the form.
5. Confirm the main address answers, then wait for the truenas-csi pods to retry: the controller reconnects on its own within a few minutes. Do not restart the cluster before the address answers.

### Remounting a disk that stopped accepting writes

On 2026-12-15 five disks failed when the NAS came back after 42 minutes, although the node waits an hour for a lost session. The kernel then remounted them read-only, and the apps failed with `Input/output error`. The cause was the kernel's limit on each command, 180 seconds by default, which the node did not raise then. See [A TrueNAS reboot is not a pause](#a-truenas-reboot-is-not-a-pause). A disk is fine once the NAS answers again, but its mount is not.

Find the affected disks on the node, read-only: `grep . /sys/block/sd*/device/state` and `dmesg -T | grep -iE 'EXT4-fs|I/O error'`. Look for `Remounting filesystem read-only`.

For each app with a broken disk, one at a time. The scale target, the Flux Kustomization and the operator resource of each app are in [`migration/volumes.sh`](migration/volumes.sh).

1. Make an undo point on the NAS: a recursive snapshot of the Kubernetes datasets (fast/k8s), named with the date, for example `before-remount-2026-12-15`. `before-recovery` already exists and is kept.
2. Pause the app and check that the pause held, as in step 1 of [If an app has an empty volume, or its zvol is gone](../../../resources/k8s/README.md#if-an-app-has-an-empty-volume-or-its-zvol-is-gone). That step also suspends the Kustomization `default`, because it undoes the suspend of the others, and pauses the operator resource (VMSingle or VLSingle) where the app has one. Then wait for the app's VolumeAttachment to be deleted (`kubectl wait --for=delete volumeattachment/<name> --timeout=5m`).
3. Scale the app back to 1. The node mounts the disk again, and the file system check corrects any errors.
4. Resume once the app is up: set `spec.paused` back to false, and resume `default` and the app's Kustomization.
5. Check the app's log for a clean start, and that its disk takes writes again.

Stop and ask if a wait times out, or if the file system check reports damage that is not corrected. Do not delete a VolumeAttachment by hand, and do not roll a disk back to an older snapshot without a decision first.

## Moving a volume

The scripts in [`migration`](migration/README.md) moved each PVC of the deployed workloads, one unit at a time. They need the retained old PV and the state kept by the run, so they are rollback tooling and not a way to rebuild a lost volume: for that, restore from backup: the Velero volumes and the Home Assistant database sections of [Restore](../velero/README.md#restore), and for `home-assistant-config` its ZFS snapshots and the `fast/nfs` replica on TrueNAS. Rolling a moved volume back re-binds its retained old PV to a recreated old PVC through `migrate-volume.sh rollback`, which needs the old NFS export and the state the run kept, not dynamic provisioning. The `nfs-provisioner` and the `nfs` class were removed in the decommission change, and no rollback needs them back. Before it deletes any PVC, set `persistentVolumeReclaimPolicy: Retain` on the old PV. Deleting a PVC, or replacing it (the swap step, or a Flux `force` apply of a PVC with a new `storageClassName`), removes only the claim: while the PV is `Retain`, its data stays on the old export. History: until the helper was removed, the `nfs` class had `reclaimPolicy: Delete` and `archiveOnDelete: "false"`, so deleting a PVC on that class deleted the Synology directory with it. The 14 old PVs are `Retain` now, and no step here needs that class.
