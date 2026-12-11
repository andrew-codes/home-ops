# TrueNAS CSI driver

The official iXsystems driver ([`truenas/truenas-csi`](https://github.com/truenas/truenas-csi), `csi.truenas.io`) gives the cluster block volumes on TrueNAS over iSCSI. Each PVC becomes its own ZFS volume (zvol) under `fast/k8s`, with an iSCSI target, an initiator allow-list and a daily snapshot task. The driver creates all of it through the TrueNAS API.

This change only installs the driver. It does not move a volume and does not remove anything. The `nfs-provisioner` Kustomization, the `nfs` StorageClass and every PVC and workload stay as they are, and they still use the Synology share `k8s-data-production` on `10.5.113.53`. The NFS provisioner stays after the migration as well, just in case. Moving each volume is a separate change.

## What this installs

| Piece                                                                                | Where                                                                                          |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| External snapshot controller and VolumeSnapshot CRDs (`external-snapshotter` v8.7.1) | [`../snapshot-controller`](../snapshot-controller), Kustomization `snapshot-controller`        |
| The driver, chart `truenas-csi` 1.4.0 with driver image `v1.4.0`                     | [`helm-release.yaml`](helm-release.yaml), Kustomization `truenas-csi`, namespace `truenas-csi` |
| StorageClass `truenas-iscsi` and VolumeSnapshotClass `truenas-snapshotclass`         | Values of the HelmRelease                                                                      |
| The API key Secret `truenas` in `truenas-csi`                                        | Sealed by the seal generator, see [The API key](#the-api-key)                                  |

The StorageClass `truenas-iscsi` has these settings:

- The default StorageClass of the cluster once the Kustomizations are on. The `nfs` class is not a default, so there is no clash.
- Protocol `iscsi`, formatted `ext4` on the node, in the pool `fast` under `k8s`. A volume is the zvol `fast/k8s/<pvc-name>`.
- Reclaim policy `Retain`. Deleting a PVC leaves the zvol and its target on TrueNAS, so a mistaken delete never reaches ZFS. A deliberate cleanup removes the orphan by hand.
- The zvol size equals the PVC request. The zvol is thick, so TrueNAS reserves the full size at creation. Add `sparse: "true"` in a new class to thin-provision. Online expansion is on. A volume cannot shrink.
- LZ4 compression and a 16K block size.
- `iscsi.initiators` allows only the node IQN `iqn.2026-12.family.smith-simms:k8s-main`. CHAP is off, because its secret would have to sit in the StorageClass.
- A daily snapshot task at 02:00, kept for 2 weeks. The retention is a first choice and is open for review.

The VolumeSnapshotClass uses deletion policy `Retain`, so a ZFS snapshot outlives its `VolumeSnapshot` object. Snapshots and clones are supported on iSCSI volumes. A snapshot of a mounted volume is crash-consistent, not application-consistent.

## Merge is gated

Both new Flux Kustomizations in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml) have `suspend: true`. Merging creates them suspended. Flux installs nothing and no live volume is touched. Nothing depends on them.

To turn them on, open a PR that removes the `suspend: true` line from `snapshot-controller` and `truenas-csi`. Do not use `flux resume`. The parent Kustomization applies the file again and suspends them again, because git is the source of truth.

Turn them on only when all of this is true:

1. The TrueNAS side and the node prerequisites below are done, and the API key is in 1Password.
2. The sealed Secret is committed.
3. `k8s-main` is the VM, it is stable, and its iSCSI initiator name is the one in the StorageClass.
4. The node reaches TrueNAS on TCP 443 and 3260.

## TrueNAS side (captain-run)

Do these once in the TrueNAS UI or shell. Agent sessions never run them, in line with [`apps/truenas/AGENTS.md`](../../../apps/truenas/AGENTS.md). Never paste the API key into chat, a log or a file.

1. **Parent dataset.** Create the filesystem dataset `fast/k8s` with LZ4 or ZSTD compression. Add no share on it. Set a quota on it only if the cluster should have a hard ceiling. `fast` is one mirror of two 2 TB SSDs, and thick zvols reserve their full size, so check that the volumes planned for it fit.
2. **iSCSI service and portal.** Start the iSCSI service and set it to start at boot. Under Shares, iSCSI, Portals, create a portal that listens on `10.5.90.74`, port 3260. The driver looks for that portal and does not create one. If no portal listens on that address, volume creation fails with `no iSCSI portal listens on`. The driver creates the targets, extents and initiator groups itself. Leave the global base name at its default.
3. **API user and key.** Create a local user for the driver, for example `k8s-csi`, with no password login and no SSH access. Give it the Full Administrator privilege. Narrower roles do not cover dataset and snapshot deletion on 25.10 ([truenas-csi issue 12](https://github.com/truenas/truenas-csi/issues/12)). TrueNAS cannot scope a key to one dataset, so a leaked key can reach every pool. The `Retain` policy and the initiator allow-list limit the damage a mistaken PVC delete can do. Create an API key for that user under Credentials, API Keys. The key is shown once.
4. **1Password.** Add the key to the `truenas` item as the field `csi-api-key`. The same item already holds `ip`, `username` and `health-dir` for [`apps/truenas`](../../../apps/truenas/README.md).
5. **Reachability.** The driver pods need `wss://10.5.90.74:443`, and the node needs TCP 3260. The node and TrueNAS are on different subnets, so both cross the router. Check both from the node before you turn the Kustomizations on.
6. **Replication of `fast/k8s`.** In Data Protection, add a recursive replication task from `fast/k8s` to `tank/replicas/k8s`. Use the snapshots the driver creates, which match the naming schema `auto-%Y-%m-%d_%H-%M`. Choose the retention on the destination. See [Backup caveat](#backup-caveat) for what this does and does not cover.

## Node prerequisites (`k8s-main`)

The node plugin runs `iscsiadm` on the host, through `nsenter` into the mount namespace of PID 1. It does not bring its own initiator. The VM needs this before the first volume.

Apply and check it with the Ansible in [`resources/k8s`](../../../resources/k8s/README.md#iscsi-initiator). A fresh `provision` or `deploy` already includes it. On the running node:

```sh
OP_VAULT=<vault> nx run resource-k8s:iscsi          # install, load, set the initiator name, enable iscsid
OP_VAULT=<vault> nx run resource-k8s:iscsi/verify   # read-only, PASS or FAIL per item
```

The run is idempotent and does not reboot the VM. The IQN is the variable `iscsi_initiator_name` in [`vars/iscsi.yml`](../../../resources/k8s/src/deployment/vars/iscsi.yml). It must stay equal to `iscsi.initiators` in [`helm-release.yaml`](helm-release.yaml); a unit test in `resources/k8s` fails when they differ. The list below is the reference for what the playbook does:

1. **Install `open-iscsi`**, so that `iscsiadm` and `iscsid` exist on the host. Enable and start `iscsid` (`systemctl enable --now iscsid`).
2. **Load the `iscsi_tcp` kernel module**, and load it at boot (a file in `/etc/modules-load.d/`).
3. **Fix the initiator name.** Write this line to `/etc/iscsi/initiatorname.iscsi`, then restart `iscsid`:

   ```text
   InitiatorName=iqn.2026-12.family.smith-simms:k8s-main
   ```

   The StorageClass allows only this IQN. If the VM is rebuilt, write the same name back. A different name is refused at login.

4. **Reach TrueNAS** on TCP 3260 (iSCSI) and 443 (API) from the node.

The node plugin pod is privileged, runs with `hostPID`, and mounts `/dev`, `/lib/modules`, `/etc/iscsi`, `/var/lib/iscsi` and `/var/lib/kubelet` from the host. The namespace `truenas-csi` opts out of the restricted Pod Security profile for that reason.

## What block volumes cannot do

An iSCSI volume is a disk that one node mounts. These limits apply to every volume:

- **ReadWriteOnce.** The driver lists `ReadWriteMany` as a block mode, but it needs a cluster filesystem such as GFS2 or OCFS2, which this cluster does not have. Treat every volume as ReadWriteOnce. On a single node, several pods can still mount one volume, because ReadWriteOnce limits a volume to one node and not to one pod.
- **No network share.** The data is not reachable from another host. Copying files in or out needs a pod, for example `kubectl cp` or a Job with `rsync`.
- **A TrueNAS reboot is not a pause.** With NFS a `hard` mount stalls and resumes. With iSCSI the session fails after the replacement timeout (120 seconds by default). A TrueNAS update reboot is longer, so the filesystems can turn read-only and the pods need a restart. The PBS VM runs on the same TrueNAS.
- **`lost+found`.** A fresh ext4 volume has a `lost+found` directory in its root. An app that needs an empty directory must use a subdirectory.
- **Ownership.** The volume root belongs to root until kubelet applies the pod's `fsGroup`. There is no root squash and no NFS ownership mapping anymore.

### Current volumes that the limits affect

This list comes from the manifests in `deployments/`. Every PVC asks for `ReadWriteMany` except the VictoriaMetrics and VictoriaLogs ones, so each moved PVC needs `ReadWriteOnce`. Every workload runs one replica on one node. One volume is mounted by more than one workload, `home-assistant-config`, and it is the only exception.

| Volume                                                                                                                       | Why it needs care                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `home-assistant-config`                                                                                                      | The one volume with more than one workload: the Deployments `home-assistant` and `home-assistant-app-daemon` both mount it. ReadWriteOnce works only while both run on the same node. A second node would break it. The one-off Job `home-assistant-db/migrate-job.yaml` also mounts it, read-only and pinned to `k8s-main`. It is applied by hand and not part of any Kustomization. |
| `asset-catalog-data` (500Gi), `couch-colors-data` (500Gi), `remodel-gallery-captures` (100Gi)                                | Read-only in the pod, and filled by hand over the Synology share. A block volume has no share to copy to, so the fill step needs a pod. Together they request 1,100Gi on a pool of about 1.8 TiB, and thick zvols reserve it all. Measure the real size first, right-size the requests, or use a thin class.                                                                          |
| `home-assistant-app-daemon-config`, `zwave`, `mqtt-data`, `ps5-config`, `golinks-data`, `homebox-data`, `couch-colors-votes` | Written by one pod each. ReadWriteOnce fits. Check the file ownership after the copy, because the Synology export squashed root.                                                                                                                                                                                                                                                      |
| `victoria-metrics-data`, `victoria-logs-data`, `grafana`                                                                     | Already ReadWriteOnce (Grafana is set in its chart values). No access change.                                                                                                                                                                                                                                                                                                         |

Not in this table: the Home Assistant PostgreSQL volume is a local PV today (`deployments/base/home-assistant-db/pv.yaml`). Moving it to a block volume is part of the migration. The Home Assistant backups mount (`10.5.90.74:/mnt/tank/backups/home-assistant`) is a static NFS mount of a share on `tank` and is not a Kubernetes volume. It stays as it is.

## Backup caveat

The replication task copies the zvols to `tank/replicas/k8s` as ZFS volumes. That is a local backup on a second pool. The existing Backblaze cloud sync task for `tank/replicas` uploads files, and a zvol has no files in it, so the cloud sync does not upload these copies. Offsite backup of the block volumes goes through Velero with CSI snapshots to Backblaze B2, and the Home Assistant database through a nightly `pg_dump` to the offsite-synced NFS share. See [`../velero`](../velero/README.md). The migration change turns Velero on once the in-scope volumes are on `truenas-iscsi`.

## TLS

The driver connects with `wss://10.5.90.74` and skips certificate verification (`truenas.insecureSkipTLS: true`). The certificate TrueNAS ships with is self-signed and issued for `localhost` only. A CA bundle cannot make it verify against the IP, so `truenas.caBundle` does not help. The connection stays on the LAN.

To verify the certificate, issue one for `10.5.90.74` in TrueNAS under Credentials, Certificates. Then set `insecureSkipTLS` to `false` and put its CA in `truenas.caBundle`. With verification on and a certificate that does not match, the pods stay un-Ready with no obvious error.

Use the IP and not `nas.smith-simms.family`. That name resolves to the tailnet gateway, not to the NAS.

## The API key

The key is never in this repo. The chart reads it from the Secret `truenas`, key `csi-api-key`, in the `truenas-csi` namespace (`truenas.existingSecret` and `truenas.existingSecretKey`). The seal generator builds that Secret from the 1Password field `csi-api-key` on the `truenas` item:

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

Prove the whole path with a canary before any real volume moves:

1. In a scratch namespace, create a PVC on `truenas-iscsi` and a pod that writes a file as a non-root user with an `fsGroup`.
2. On TrueNAS, check that the zvol `fast/k8s/pvc-<uid>` exists with the right size, and that its target allows only the node IQN.
3. Check on the node that `iscsiadm -m session` shows the session, and inside the pod that the mount works and the ownership is right.
4. Expand the PVC online, then take a `VolumeSnapshot` and restore a clone from it.
5. Restart the pod and then the node, and check that the volume comes back.
6. Delete the PVC. The zvol must stay, because of `Retain`. Remove the canary zvol and its target on TrueNAS by hand.

The controller and node pods crash-loop while TrueNAS is unreachable, and they recover on their own when it answers.

## Moving a volume

A later change moves each PVC. The `nfs-provisioner` and the `nfs` class stay after the last one. Before it deletes any PVC, set `persistentVolumeReclaimPolicy: Retain` on the old PV. The `nfs` class has `reclaimPolicy: Delete` and `archiveOnDelete: "false"`, so deleting a PVC deletes the Synology directory at once. A Flux `force` apply of a PVC with a new `storageClassName` deletes and recreates it, with the same result.
