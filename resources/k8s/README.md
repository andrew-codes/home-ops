# k8s-main

`k8s-main` is the cluster's only node: control plane and worker, without a GPU. It runs as a
**QEMU VM** on `pve-next` (not an LXC container), so the kernel is its own and the iSCSI initiator needed for
TrueNAS block storage works. Kubernetes is kubeadm on Ubuntu 24.04; see [AGENTS.md](AGENTS.md) for the version pin and
the deploy paths.

|          |                                                                                                                                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hostname | `k8s-main` (fixed in `scripts/node.ts`: workloads and the local PV pin to this node name)                                                                                                                |
| Address  | `k8s/ip` (10.2.0.144), the same as the old container                                                                                                                                                     |
| Guest ID | `1` + the address digits (`120144`). The old container is CT `20144`; guest IDs are unique, so the container stays as the rollback                                                                       |
| Size     | 16 cores (host CPU type), 64 GiB RAM, 320 GiB disk on `local-lvm`: the old container's limits. Starts at boot, order 3                                                                                   |
| Boot     | Clone of the Ubuntu 24.04 cloud-image template `proxmox/vm-template-id`, cloud-init user-data from the `local` snippet storage                                                                           |
| iSCSI    | `open-iscsi` (`iscsid`) with a fixed initiator name, and `multipath-tools` (`multipathd`, `find_multipaths yes`), `iscsi_tcp` and `dm_multipath` loaded at boot; see [iSCSI initiator](#iscsi-initiator) |

## How it is provisioned

`nx run resource-k8s:provision` does, in order:

1. `src/provision/pve-prepare.yml` on pve-next (as the admin user `pve:deploy` created, with your SSH key): enables
   `snippets` on the `local` storage, creates the storage's `snippets` directory (Proxmox does not), writes
   `k8s-main-user.yaml` into it (hostname, SSH keys, root login, `qemu-guest-agent`), and builds the template from the
   Ubuntu cloud image if the template ID does not exist yet.
2. Terraform (`src/provision/provision.tf`): clones the template into the VM.
3. `src/provision/provision.yml`: waits for SSH.
4. `nx run resource-k8s:deploy` (`scripts/deploy.ts`): `reset-k8s` (skipped on a fresh VM with no kubeadm), `prepare` (packages, containerd, kubeadm, iSCSI,
   multipath), `restore-state` (only with `--restore`), `setup-k8s` (kubeadm init,
   Flannel). It then saves the kubeconfig to `k8s/config`.

This is how the running VM was created. The VM (guest ID `120144`) runs on `pve-next` after the cut-over described
[below](#migrating-from-the-lxc-container-ct-20144---done), and the old container is stopped.

## iSCSI initiator

The TrueNAS CSI driver ([infrastructure/base/truenas-csi](../../infrastructure/base/truenas-csi/README.md)) needs an iSCSI
initiator on the node. `src/deployment/tasks/iscsi-initiator.yml` installs `open-iscsi`, loads `iscsi_tcp` now and at boot
(`/etc/modules-load.d/iscsi-tcp.conf`), writes `InitiatorName=` to `/etc/iscsi/initiatorname.iscsi` and enables `iscsid`.
It restarts `iscsid` only when the name file changed. `prepare.yml` (fresh deploy) and `playbooks/iscsi.yml` share it.
It also sets `node.session.timeo.replacement_timeout` in `/etc/iscsi/iscsid.conf` to `iscsi_replacement_timeout` (3600
seconds, see `vars/iscsi.yml`), so a TrueNAS outage hangs a pod's I/O and does not turn its filesystem read-only. New node
records copy that default. The same task updates existing node records and writes `recovery_tmo` of live sessions, which
takes effect at once and logs nothing out. The reasoning and the trade-off are in the
[CSI README](../../infrastructure/base/truenas-csi/README.md#a-truenas-reboot-is-not-a-pause).

- `nx run resource-k8s:iscsi` applies it to the running node. Idempotent; it does not reboot the VM.
- `nx run resource-k8s:iscsi/verify` changes nothing and prints PASS or FAIL for: `iscsiadm` and `iscsid` installed,
  `iscsid` running, `iscsi_tcp` loaded, the initiator name, the replacement timeout in `iscsid.conf` and on every live
  session, and TCP 3260 and 443 from the node to `truenas/ip`. It exits non-zero when any item fails.
- The IQN is `iscsi_initiator_name` in `src/deployment/vars/iscsi.yml`. The StorageClass allows only that name
  (`iscsi.initiators` in `infrastructure/base/truenas-csi/helm-release.yaml`), so the two must stay equal; a unit test
  checks it. A rebuilt VM gets the same name back.

## Migrating from the LXC container (CT 20144) - done

> **Historical record.** The cut-over has happened: `k8s-main` runs as the VM, the container CT 20144 is stopped (it is
> kept, not destroyed) and the node object and PVCs in the cluster keep their original creation dates, so the etcd restore
> carried across. The steps below are kept as the record of what was done and as the rebuild path for a fresh VM. Two
> things changed after the cut-over: the Home Assistant PostgreSQL volume and the other volumes moved from NFS to TrueNAS
> iSCSI, so `/mnt/data/home-assistant-postgres` and the local PV `home-assistant-postgres-pv` (now `Released`) are no
> longer used; and the container's etcd is the copy from before the cut-over (see [Rollback](#rollback)).

The cluster's objects (PVCs and the NFS paths they bind to, Secrets, the Sealed Secrets key, Flux state) live in etcd.
The NFS provisioner names each volume directory after the PVC's UID, so an **empty** new cluster would create new, empty
directories and leave the existing data orphaned. The migration therefore carries etcd and the PKI across
(`--restore`), and Flux then simply reconnects to the same cluster.

### Before: save state (container still running)

1. `OP_VAULT=home-ops nx run resource-k8s:backup` saves an etcd snapshot and `/etc/kubernetes/pki` to
   `resources/k8s/._secrets/<env>/backup/` (git-ignored, private keys: never print, commit or share it). Check that
   both files exist and are not empty. Keep a copy in 1Password.
2. Copy the one volume that lives on the node's own disk, `/mnt/data/home-assistant-postgres` (local PV
   `home-assistant-postgres-pv`, 20Gi), to the NAS or your machine. Stop the `home-assistant-postgres` StatefulSet first
   (`kubectl scale statefulset home-assistant-postgres --replicas=0`), then
   `rsync -a root@<k8s/ip>:/mnt/data/home-assistant-postgres/ <destination>/`. Run `pct config 20144` on the old host
   first: if `/mnt/data` is a bind mount from the Proxmox host, the data is already off the container.
3. Confirm nothing else is on the node's disk: `kubectl get pv` should show only `nfs` volumes plus that local PV.
4. Confirm the Proxmox settings: `proxmox/vm-template-id` is a free
   ID or an existing template, `proxmox/*` entries point at pve-next, and `pve-next/host` is set.

### Cut over

5. On pve-next: `pct shutdown 20144` then `pct set 20144 --onboot 0`. The VM takes the same address, so the container
   must not start again by accident. Do not destroy it.
6. `nx run resource-k8s:clean/provision` to drop any Terraform state from the container days (provision refuses to run
   while the state tracks an LXC, since applying it would destroy the container).
7. `OP_VAULT=home-ops nx run resource-k8s:provision --restore`. It takes the pve-prepare, Terraform and deploy steps
   above, and restores etcd and the PKI before `kubeadm init`. Without `--restore` you get an empty cluster.
8. Restore the postgres directory onto the VM before the pod starts it empty: `rsync -a <source>/ root@<k8s/ip>:/mnt/data/home-assistant-postgres/`,
   then `chown -R` to the uid the pod runs as if the copy changed it, and scale the StatefulSet back to 1.
9. Reconnect Flux: `OP_VAULT=home-ops nx run resource-fluxcd:provision` (idempotent, re-applies the controllers from git).
   Always pass `-n default` to `flux` commands; see [resources/fluxcd/AGENTS.md](../fluxcd/AGENTS.md).
10. Run `nx run pve:deploy-observability`, `nx run pve:deploy-metrics` and `nx run pve:deploy-guest-observability`
    so the host and the guest send logs and metrics to the new node.

### Verify

- `kubectl get nodes` shows `k8s-main` `Ready`, with the same `kubectl get pvc -A` as before (all `Bound`).
- `flux get kustomizations -n default` and `flux get sources git -n default` are `Ready` at the current commit.
- `kubectl get pods -A` settles.
- `kubectl get sealedsecrets -A` shows no `Unseal` errors (the controller found its old key in etcd).
- On the VM: `systemctl is-active iscsid multipathd` is `active`, `cat /etc/iscsi/initiatorname.iscsi` prints the
  node's IQN (this is the value a TrueNAS iSCSI target must authorise), `lsmod | grep iscsi_tcp` finds the module.
- `qm agent 120144 ping` succeeds on pve-next.
- Home Assistant and its database come back with their data (the local PV restore in step 8).

### If a restore does not take

If `kubeadm init` fails after the restore, run
`nx run resource-k8s:deploy` (no `--restore`) to get an empty cluster, then recover each workload's data by pointing its
PV at the old directory on the NAS (`/volume1/k8s-data/<namespace>-<pvc>-<pv>`), or use the rollback below.

### Rollback

Rolling back returns the cluster to the container's etcd, which is the state at the cut-over. Later changes, such as the
volumes that moved from NFS to TrueNAS iSCSI, are not in it, so roll back with that in mind.

On pve-next: `qm shutdown 120144` (or `qm stop 120144`), `qm set 120144 --onboot 0`, then `pct start 20144` and
`pct set 20144 --onboot 1`. The container's own disk and etcd are untouched, so the cluster comes back as it was at the
cut-over. Only once the VM has run well for a few days: `pct destroy 20144 --purge`, and remove the container from the PBS
backup retention if you want the space.

## Not in scope

Moving volumes to TrueNAS, the iSCSI StorageClass, and the TrueNAS CSI driver itself (pull request 1200:
https://github.com/andrew-codes/home-ops/pull/1200). This change only makes the node able to run them; PR 1200 depends
on it.
