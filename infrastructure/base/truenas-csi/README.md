# TrueNAS CSI driver

The official iXsystems driver ([`truenas/truenas-csi`](https://github.com/truenas/truenas-csi), `csi.truenas.io`) gives the cluster volumes on TrueNAS. Each PVC becomes its own ZFS dataset under `fast/k8s`, with a quota, an NFS export for the node and a daily snapshot task. The driver creates all of it through the TrueNAS API.

This change only installs the driver. It does not move a volume. The `nfs-provisioner` Kustomization, the `nfs` StorageClass and every PVC and workload stay as they are, and they still use the Synology share `k8s-data-production` on `10.5.113.53`. Moving each volume is a separate change.

## Why NFS

`k8s-main` is the LXC container CT 20144 on Proxmox, not a VM. A container has no iSCSI stack and cannot load `nvme_tcp`, so iSCSI and NVMe-oF do not work from this node. The driver's NFS protocol works, because the node already mounts NFS today. If the node becomes a VM later, block storage becomes possible, and the Home Assistant PostgreSQL volume is the first candidate.

## What this installs

| Piece                                                                                                       | Where                                                                                          |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| External snapshot controller and VolumeSnapshot CRDs (`external-snapshotter` v8.7.1)                        | [`../snapshot-controller`](../snapshot-controller), Kustomization `snapshot-controller`        |
| The driver, chart `truenas-csi` 1.4.0 with driver image `v1.4.0`                                            | [`helm-release.yaml`](helm-release.yaml), Kustomization `truenas-csi`, namespace `truenas-csi` |
| StorageClasses `truenas-nfs` and `truenas-nfs-fsgroup`, and the VolumeSnapshotClass `truenas-snapshotclass` | Values of the HelmRelease                                                                      |
| The API key Secret `truenas` in `truenas-csi`                                                               | Sealed by the seal generator, see [The API key](#the-api-key)                                  |

The two StorageClasses differ only in how NFS handles file ownership.

- **`truenas-nfs`** keeps the driver default. The export maps every client write to `root:wheel`.
- **`truenas-nfs-fsgroup`** sets `nfs.rootSquash: "false"`, so the export is `no_root_squash`. Kubelet then chowns the volume root to the pod's `fsGroup`. Use it for workloads that check ownership, such as Mosquitto (uid 1883) and Grafana (uid 472). The pod must set `securityContext.fsGroup`.

Both classes share these settings:

- Reclaim policy `Retain`. Deleting a PVC leaves the dataset and its export on TrueNAS, so a mistaken delete never reaches ZFS. A deliberate cleanup removes the orphan by hand.
- Volumes land in `fast/k8s/<pvc-name>`, with LZ4 compression. The quota (`refquota`) equals the PVC request, and online expansion is on.
- The export allows only the node, `10.2.0.144/32`. If the node gets another address, add a class with the new `nfs.networks`, because class parameters are immutable.
- Mount options `nfsvers=4.1,hard,noatime`. A `hard` mount stalls and resumes when TrueNAS reboots instead of failing.
- A daily snapshot task at 02:00, kept for 2 weeks. Change `snapshot.retention` and `snapshot.retentionUnit` in the HelmRelease for new volumes. The retention is a first choice and is open for review.

The VolumeSnapshotClass uses deletion policy `Retain`, so a ZFS snapshot outlives its `VolumeSnapshot` object.

Not in scope:

- **Home Assistant PostgreSQL** stays on its local PV (`deployments/base/home-assistant-db/pv.yaml`) until the node is a VM. The nightly PBS container backup covers it.
- **The Home Assistant backups mount** (`10.5.90.74:/mnt/tank/backups/home-assistant`) stays a static NFS mount. It is a share on `tank`, and the Backblaze cloud sync reads that path.

## Merge is gated

Both new Flux Kustomizations in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml) have `suspend: true`. Merging creates them suspended. Flux installs nothing and no live volume is touched. Nothing depends on them.

To turn them on, open a PR that removes the `suspend: true` line from `snapshot-controller` and `truenas-csi`. Do not use `flux resume`. The parent Kustomization applies the file again and suspends them again, because git is the source of truth.

Turn them on only when all of this is true:

1. The TrueNAS side below is done, and the API key is in 1Password.
2. The sealed Secret is committed.
3. The pve-next restore is finished, and CT 20144 has been stable for a few days. The restored etcd must not predate the new storage objects.
4. The node answers on `10.2.0.144`, and it reaches TrueNAS on 443 and 2049.

## TrueNAS side (captain-run)

Do these once in the TrueNAS UI or shell. Agent sessions never run them, in line with [`apps/truenas/AGENTS.md`](../../../apps/truenas/AGENTS.md). Never paste the API key into chat, a log or a file.

1. **Parent dataset.** Create the filesystem dataset `fast/k8s` with LZ4 or ZSTD compression and atime off. Add no share on it. Set a quota on it only if the cluster should have a hard ceiling. `fast` is one mirror of two 2 TB SSDs, so check that the data planned for it fits.
2. **NFS service.** Confirm that the NFS service is running with NFSv4 on and that it starts at boot. It already runs for the Home Assistant backup mount.
3. **API user and key.** Create a local user for the driver, for example `k8s-csi`, with no password login and no SSH access. Give it the Full Administrator privilege. Narrower roles do not cover dataset and snapshot deletion on 25.10 ([truenas-csi issue 12](https://github.com/truenas/truenas-csi/issues/12)). TrueNAS cannot scope a key to one dataset, so a leaked key can reach every pool. The `Retain` policy and the node-only export limit the damage a mistaken PVC delete can do. Create an API key for that user under Credentials, API Keys. The key is shown once.
4. **1Password.** Add the key to the `truenas` item as the field `csi-api-key`. The same item already holds `ip`, `username` and `health-dir` for [`apps/truenas`](../../../apps/truenas/README.md).
5. **Reachability.** The driver pods need `wss://10.5.90.74:443`, and the node needs TCP 2049. The node is on `10.2.0.0/24` and TrueNAS on `10.5.90.0/24`, so both cross the router. Port 2049 works today. Check 443 from the node before you turn the Kustomizations on.
6. **Replication of `fast/k8s`.** In Data Protection, add a recursive replication task from `fast/k8s` to `tank/replicas/k8s`. Use the snapshots the driver creates, which match the naming schema `auto-%Y-%m-%d_%H-%M`. Choose the retention on the destination. The existing Backblaze task for `tank/replicas` then uploads the copy, and it already runs without Take Snapshot because the path has child datasets. A direct cloud sync of `fast/k8s` does not work, because TrueNAS refuses Take Snapshot for a path with children.

The driver creates and removes the per-volume datasets, exports and snapshot tasks itself. Do not create them by hand.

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

The node plugin is privileged, runs on the host network and mounts `/var/lib/kubelet` with bidirectional mount propagation. That is untested inside the LXC container that `k8s-main` is. Prove it with a canary before any real volume moves:

1. In a scratch namespace, create a PVC on `truenas-nfs-fsgroup` and a pod that writes a file as a non-root user with an `fsGroup`.
2. On TrueNAS, check that `fast/k8s/pvc-<uid>` exists with the right `refquota` and that its export allows only `10.2.0.144`.
3. Check that the mount works inside the container, and that the ownership is right.
4. Expand the PVC online, then take a `VolumeSnapshot` and restore a clone from it.
5. Delete the PVC. The dataset must stay, because of `Retain`. Remove the canary dataset and its export on TrueNAS by hand.

If step 3 fails, the node cannot use the driver as it is. Stop and rebuild the node as a VM first.

The controller and node pods crash-loop while TrueNAS is unreachable, and they recover on their own when it answers.

## Moving a volume

A later change moves each PVC. Before it deletes any PVC, set `persistentVolumeReclaimPolicy: Retain` on the old PV. The `nfs` class has `reclaimPolicy: Delete` and `archiveOnDelete: "false"`, so deleting a PVC deletes the Synology directory at once. A Flux `force` apply of a PVC with a new `storageClassName` deletes and recreates it, with the same result.
