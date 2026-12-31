# k8s-main

`k8s-main` is the cluster's only node: control plane and worker, without a GPU. It runs as a
**QEMU VM** on `pve-next` until it is moved to `pve-node-2` (see [Moving the VM](#moving-the-vm-to-pve-node-2)); it is not an LXC container, so the kernel is its own and the iSCSI initiator needed for
TrueNAS block storage works. Kubernetes is kubeadm on Ubuntu 24.04; see [AGENTS.md](AGENTS.md) for the version pin and
the deploy paths.

|                 |                                                                                                                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hostname        | `k8s-main` (fixed in `scripts/node.ts`: workloads and the local PV pin to this node name)                                                                                                                             |
| Address         | `k8s/ip` (10.2.0.144), the same as the old container                                                                                                                                                                  |
| Guest ID        | `1` + the address digits (`120144`). The old container was CT `20144`, destroyed on 2026-12-15; see [Rollback](#rollback)                                                                                             |
| Size            | 16 cores (CPU type `x86-64-v3` since the move's restart; `host` before it), 24 GiB RAM, 320 GiB disk on `local-lvm`. Starts at boot, order 3. The memory was 64 GiB, the old container's limit; see [Memory](#memory) |
| Boot            | Clone of the Ubuntu 24.04 cloud-image template on the VM's node (`vmTemplateId` in `scripts/node.ts`), cloud-init user-data from the `local` snippet storage                                                          |
| Storage network | A second NIC on `vmbr1` (fixed MAC `storage_nic_mac` in [`vars/storage-network.yml`](src/deployment/vars/storage-network.yml)) at `192.168.20.2/29`, no gateway; see [Storage network](#storage-network)              |
| iSCSI           | `open-iscsi` (`iscsid`) with a fixed initiator name, and `multipath-tools` (`multipathd`, `find_multipaths yes`), `iscsi_tcp` and `dm_multipath` loaded at boot; see [iSCSI initiator](#iscsi-initiator)              |

## How it is provisioned

The `nx` commands on this page read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the
`home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

`yarn nx run resource-k8s:provision` does, in order:

1. `src/provision/pve-prepare.yml` on the VM's node (pve-next until the move, pve-node-2 after it; as the admin user
   `pve:deploy` created, with your SSH key): enables `snippets` on the `local` storage, creates the storage's `snippets`
   directory (Proxmox does not), writes `k8s-main-user.yaml` into it (hostname, SSH keys, root login,
   `qemu-guest-agent`), and builds the template from the Ubuntu cloud image if the template ID does not exist yet. A
   template ID another node of the cluster holds is refused, since a clone needs its template on the VM's node.
2. Terraform (`src/provision/provision.tf`): clones the template into the VM.
3. `src/provision/provision.yml`: waits for SSH. Then the VM's [host key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes) is read through its node and saved, so step 4 signs in to a VM it just made.

For the node that takes the VM after the move (pve-node-2), `yarn nx run resource-k8s:snippet-node` writes the same
`k8s-main-user.yaml` on that node (`src/provision/snippet-node.yml`, the same tasks as step 1 through
`src/provision/tasks/snippet.yml`). It creates no VM, template or state. `apps/pve`'s `verify-node-ready` checks that the
file is there.

4. `yarn nx run resource-k8s:deploy` (`scripts/deploy.ts`): `reset-k8s` (`kubeadm reset`, skipped on a fresh VM with no kubeadm, and
   [detaching the iSCSI volumes](#deploy-on-a-node-that-has-volumes)), `prepare` (packages, containerd, kubeadm, iSCSI,
   multipath), `restore-state` (only with `--restore`), `setup-k8s` (kubeadm init,
   Flannel). It then saves the kubeconfig to `k8s/config`.

The VM accepts every public key in `proxmox/ssh-key/public` and `dev/ssh-key/public` (one key per line, checked before any write, see [`@ha/ssh-public-keys`](../../packages/ssh-public-keys/README.md)); each lands as one quoted line in the cloud-init user-data. Cloud-init seeds the keys when the VM is created and does not backfill a running k8s-main: a key added later reaches it only by adding the line to `~/.ssh/authorized_keys` there. Do not run `yarn nx run resource-k8s:provision` or `yarn nx run resource-k8s:deploy` to add a key: both reset kubeadm. Terraform ignores changes to `sshkeys`, so editing the 1Password fields never shows up as a change that `vm-plan` or `vm-apply` (the NIC-only workflow) would refuse.

This is how the running VM was created. The VM (guest ID `120144`) was created on `pve-next` after the cut-over described
[below](#migrating-from-the-lxc-container-ct-20144---done), and the old container is gone. The Terraform node is the second
node, by its name in Proxmox (`pve-node-2/hostname`), so `provision` refuses while Proxmox still runs the VM on `pve-next`.

### The Proxmox certificate

The Terraform of `resources/windows-dev`, `resources/firstmate-vm`, `resources/ops-runner`, `apps/tailscale` and
`apps/pihole` checks the certificate in the same way, so one trust of the Proxmox API address that each project configures covers all of them.

`provision`, `vm-plan`, `vm-apply` and `vm-plan/no-change` sign in to the Proxmox API of pve-next with the
fields `pve-next/host` and `pve-next/password`. Terraform checks the certificate of the configured API address before it sends the password; each `provision.tf` fixes that check on. It checks again when it applies a saved plan, because it signs in again. When the computer does not trust the certificate, the verification error (`x509`) stops the API login. An API address that does not
start with `https://` is refused too.

- **On the MacBook Pro**, the keychain decides. Trust the cluster's CA for pve-next once, as
  [Trust the machines](../k8s-ci/README.md#trust-the-machines) shows. The CI cluster uses the same trust.
- **In the job `k8s-main:vm-no-change`**, nothing trusts pve-next yet.
  [`scripts/api-certificate.ts`](scripts/api-certificate.ts) signs in to pve-next with the job's checked SSH login and
  reads the certificate that the running API presents. Terraform trusts that one certificate and no CA.

When pve-next has a certificate of its own (`pveproxy-ssl.pem`) and its API presents that one, the job trusts that one. The
job stops before it plans, and says why, in three cases:

- The certificate does not list the address in `pve-next/host`. Terraform would refuse it too.
- The certificate can sign other certificates. Trusting it would also trust every server it signs, the state bucket's
  included.
- The certificate lists a name that is not pve-next's own, such as a wildcard name, a second address or another service.
  Terraform uses the same trust for every server, so the certificate could then stand for that service too. The message
  gives the name. Give pve-next a certificate with only its own names, or run `vm-plan` on a computer that already trusts
  the certificate. Its own names are its address, `localhost`, `pve-next`, and `pve-next` with the domain that
  `hostname -d` prints on it. The same short name in another domain is another server. The certificate that Proxmox makes
  for a node by default lists only its own names.

The MacBook Pro needs no step for such a certificate when a public authority signed it and it lists the `pve-next/host`
value. If another CA signed it, trust that CA the same way as the cluster's.

## Moving the VM to pve-node-2

`pve-node-2` is the title of the second node's 1Password item. Its name in Proxmox is another one, the `hostname` field of that item. `move-node` and Terraform read the name there, and what they print shows that name. `move-node` also reads the address in the `host` field, and stops when the cluster has another address for that name. Before the play starts, it compares the host key of both nodes with the saved ones and stops when one is another. From `pve-next` it signs in to that address only with the saved host key, whatever the ssh settings of `pve-next` say. `qm migrate` makes its own connections, to that address and, when the cluster has a migration network, to a second one there. It takes no ssh options, so the play puts a small script in the place of `/usr/bin/ssh`. Only `qm migrate`, and the early sign-ins that the offline copy makes for it, can see that script. The script adds the same saved host key, so the key that the cluster keeps and the ssh settings of `pve-next` cannot let another machine in. Its other ssh settings, such as a port, still count. The play stops before any change when Proxmox HA manages the VM, because HA would then make the move itself.

The offline copy makes its sign-ins to `pve-node-2` in two parts:

- **Before it stops the VM**, the play makes the sign-ins that `qm migrate` starts with, through the same script and with Proxmox's own code: one to the address above and, when the cluster has a migration network, one to the second address. They have 60 seconds together. When another machine answers at either address, or one of them does not answer in time, the VM keeps running.
- **After the VM has stopped**, `qm migrate` makes those sign-ins again and then opens another connection, which carries the disk. The play cannot try that one before, because that would already copy, and the 60 seconds do not cover it. If the ssh settings of `pve-next` send only that connection to another machine, the saved host key still refuses it, but the VM is stopped by then. Step 5 below says how to start it again.

The move has one planned restart, then a live move. The restart gives the VM a CPU type both nodes have (`x86-64-v3`), because a live move needs the same CPU type on both sides. The live move keeps the VM running while its disk copies. The steps run in this order. The play is `src/provision/move-node.yml`, and each mode is an nx target:

A crew runs the checks, as read jobs on firstmate approved from a phone ([the move's reads](../../scripts/bin/home-ops-jobs.md#the-k8s-main-moves-reads)): `unifi:storage-verify` for step 0, `k8s-main:move-plan` for step 1, `k8s-main:moved` and `k8s-main:node-ready` after step 4, and `k8s-main:iscsi-throughput` and `k8s-main:iscsi-verify` for step 6. After step 1, a crew also runs one changing job, `pve-node-2:disk-sync`: it writes a temporary file on `pve-node-2` and nothing else. Steps 2 to 5 change the VM: only Andrew runs them, from Andrew's MacBook Pro, with the commands below. The commands of the checks are for a session Andrew runs there too.

In a sitting at the MacBook Pro, one 1Password approval should be enough: run all of a sitting's steps from one terminal session, after one signing request first, so its vault reads share that approval. This is not proven yet; the first run settles it.

0. Storage link check, the first live step, before any change: `OP_VAULT=home-ops yarn nx run unifi:storage-verify`. It reads the link state and the speed of the three storage ports and writes nothing, and it changes no switch port: switch port 16 stays on `Storage access`. Stop the whole move when a port is down or under 1000 Mbit/s, because the storage path then cannot carry the iSCSI volumes at the speed the plan assumes. The copy during the move uses the management path, so this check does not measure it; the copy time is the 900 Mbit/s figure below.

1. `OP_VAULT=home-ops yarn nx run resource-k8s:move-node/plan`: changes nothing. It checks the cluster quorum, both nodes, that both nodes run the CPU type x86-64-v3, the VM's name and disk, that the VM's bridges (`vmbr0`, `vmbr1`) exist on `pve-node-2` with one port each and that each port has link, that the thin pool has room for the used disk plus 50 GiB, that the cloud-init snippet on `pve-node-2` is the same as on `pve-next`, and that the backups can be listed. It names the newest one, or none, and does not judge its age: step 2 makes the protected backup, and step 4 refuses without it. It prints the used size, the route (online once the CPU type is shared, otherwise after the restart), and the copy time of the offline route at 107 MiB/s. Run from a phone, as the job `k8s-main:move-plan`, it reads no backup and names none: Proxmox activates a storage to list it, whatever the storage then is.
   Before step 2, a crew also runs the job `pve-node-2:disk-sync` ([the disk sync test](../../scripts/bin/home-ops-jobs.md#the-disk-sync-test-of-pve-node-2)). It runs only as a job. It measures for two minutes how fast the drive under the VM disks of `pve-node-2` completes small synced writes, because `etcd` stops working well on a drive that is slow at them. Stop the whole move when its receipt does not say `STAGE=OK`. Its section says how to tell a drive that is too slow from a test that is not complete or gave no result.
2. `... resource-k8s:move-node/backup`: takes a protected backup to `pbs-nas` and reads its settings back. The move refuses without one under two hours old.
3. `... resource-k8s:move-node/restart`: sets the CPU type to `x86-64-v3`, stops the VM once, starts it on `pve-next` and checks the new type. This is the one planned outage before the move. Run it at a time you choose. It refuses before it stops anything when either node lacks a CPU flag of x86-64-v3.
4. `... resource-k8s:move-node`: moves the running VM and its disk to `pve-node-2` online (`qm migrate --online --with-local-disks`), then waits for the Kubernetes node `k8s-main` to be Ready. If Proxmox aborts the online move, the VM stays running on `pve-next` and the command stops with the reason. It never falls back to the offline copy.
5. Only if step 4 cannot be used, and you choose it: `... resource-k8s:move-node/offline` stops the VM, copies it offline, starts it on `pve-node-2` and waits for the Kubernetes node. It is a separate target and is never started by the online move. If the connection that carries the disk met another machine, the error says `Host key verification failed` and the VM is stopped. Wait until `qm migrate` has ended. Then check on `pve-next` that `qm status 120144` says `stopped` and that `qm config 120144` still lists the VM's disk, and start it there with `qm start 120144`.
6. After step 4: `OP_VAULT=home-ops yarn nx run resource-k8s:iscsi/throughput`, a read-only check of one attached iSCSI disk. It reads 1 GiB with direct I/O into `/dev/null` and fails when no iSCSI disk is attached or the read is under 50 MiB/s. Then run `OP_VAULT=home-ops TRUENAS_ISCSI_PATH=storage STORAGE_LINKS_CABLED=confirmed yarn nx run resource-k8s:iscsi/verify`. When either fails, move back online (see [Going back](#moving-the-vm-to-pve-node-2)). Both checks change nothing.

The move never copies the cloud-init snippet. It refuses when the snippet on `pve-node-2` is missing or differs from `pve-next`'s; install it there with `resource-k8s:snippet-node` first.

**Outage.** Two outages at most. The restart (step 3) takes the VM down for about 5 to 10 minutes (estimate). The online move (step 4) takes it down for seconds, and the disk copies for about 51 minutes with the VM running (estimate). That copy time is 320 GiB at 107 MiB/s, the 900 Mbit/s measured between the nodes on the management path, which a migration uses by default. The storage path is read by the link check (step 0) and by the iSCSI read after the move (step 6). The offline copy (step 5) takes the VM down from its shutdown until its Kubernetes node is Ready again. An offline LVM-thin move copies the whole virtual size (320 GiB) rather than the used part, because Proxmox's export reads the whole block device. The disk stays thin on arrival. At 107 MiB/s that is about 51 minutes, and at 50 MiB/s about 1 hour 49 minutes. Plan mode prints these times at the same 107 MiB/s. Replication does not apply: Proxmox supports it only on ZFS.

**What stops at home while the VM is down:** Home Assistant and its database (`home-assistant-db` is pinned to this node by a local volume), and the workloads in `deployments/production` and `deployments/base`: alexa, voice-agent, zwavejs, mqtt, ps5, homebox, golinks, remodel, asset-catalog, couch-colors, control4-licenses, pihole-monitoring, the exporters, alerting, cloudflared, the nightly pg_dump (03:30 UTC) and Velero (04:30 UTC) jobs, and the etcd backup job. The restart stops them, and the offline copy stops them again. The backup server (Proxmox Backup Server) runs on the NAS, not on this VM, and nothing the move needs runs on the VM.

**Provision.** `yarn nx run resource-k8s:provision` plans first and refuses, before it writes anything, when the plan would change the running VM's CPU type. Until the restart has run, k8s-main's CPU type differs from `provision.tf`, so provision refuses; after the restart, the two match and provision runs as before.

**Going back.** Move it back first, so every write made on `pve-node-2` is kept. While the VM runs there and both nodes share the CPU type, run `qm migrate 120144 pve-next --online --with-local-disks --targetstorage local-lvm` on `pve-node-2`. If Proxmox refuses that, stop the VM there with `qm stop 120144`, run the same command without `--online`, then start it on `pve-next`. The CPU type stays `x86-64-v3` after a move back; `qm set 120144 --cpu host` with the VM stopped returns it, and a start applies it. Restoring the backup is the last resort: a restore drops everything written since that backup was taken, including the data of every workload above. [The rollback steps](#rollback) describe that restore. No step here undoes the storage network with `UNIFI_STORAGE=remove`: it takes the NAS and pve-next ports off the storage network and cuts the live iSCSI (see [apps/unifi](../../apps/unifi/README.md#rollback)).

**Memory on pve-node-2** (125.7 GiB): this VM 24 GiB, the HOO-707 CI machine (`k8s-ci`) 24 GiB, and the Windows CI machine 8 GiB. The configured maxima, 56 GiB, with `k8s-ci`'s 8 GiB host reserve, make 64 GiB, which leaves about 61 GiB free.

## Terraform state

The state is not in the clone. Every Terraform project in this repository keeps its state in one private Backblaze B2
bucket, through Terraform's `s3` backend, under its own key (this one: `k8s/terraform.tfstate`). The bucket, its S3
endpoint and an application key limited to it are the fields `bucket`, `s3-url`, `key-id` and `application-key` of the
1Password item `terraform-state`; `@ha/terraform` reads them and passes them to Terraform. Every clone then uses the same
state, and deleting a clone, running the tests or running `clean/provision` cannot remove it. The bucket keeps every
version of a state file, so a bad write can be rolled back in the Backblaze web page. See
[Where the states live](../../packages/terraform/README.md).

`vm-plan` and `vm-apply` read the state with `terraform state pull` and stop before planning unless it holds the VM: the
resource `proxmox_vm_qemu.k8s-main-node` with the guest ID `120144`. Otherwise they say what it holds instead. The ID in the
state starts with the node the VM was created on, because the provider keeps that part when the VM moves. So
`pve-next/qemu/120144` stays correct after the move. Terraform gives no error for an empty or wrong place, it only plans a
create, so that check is the guard. `provision` also stops when the state still tracks an LXC container, and its prepare play stops before it writes when the
guest exists and the state does not hold it.

Do not import the VM to rebuild a lost state: an import plans a replacement, because the state then lacks `clone_id`.
`prevent_destroy` makes that plan fail.

`yarn nx run resource-k8s:clean/provision` deletes the clone's working files and any leftover local `terraform.tfstate`. It does
not touch the bucket. Run it only to drop a local state that no longer describes a guest you want to keep, and never before
`terraform state pull` shows that the bucket holds the VM: in a clone whose local file is the only copy, it deletes the only
copy.

## iSCSI initiator

The TrueNAS CSI driver ([infrastructure/base/truenas-csi](../../infrastructure/base/truenas-csi/README.md)) needs an iSCSI
initiator on the node. `src/deployment/tasks/iscsi-initiator.yml` installs `open-iscsi`, loads `iscsi_tcp` now and at boot
(`/etc/modules-load.d/iscsi-tcp.conf`), writes `InitiatorName=` to `/etc/iscsi/initiatorname.iscsi` and enables `iscsid`.
It restarts `iscsid` only when the name file changed. `prepare.yml` (fresh deploy) and `playbooks/iscsi.yml` share it.
It also sets `node.session.timeo.replacement_timeout` in `/etc/iscsi/iscsid.conf` to `iscsi_replacement_timeout` (3600
seconds, see `vars/iscsi.yml`), so a TrueNAS outage hangs a pod's I/O and does not turn its filesystem read-only. New node
records copy that default. The same task updates existing node records and writes `recovery_tmo` of live sessions.

That hour only holds together with the SCSI command timeout of the iSCSI disks, `iscsi_command_timeout` (630 seconds; the
kernel default of 30 loses writes after a 3 minute outage). The task writes a udev rule for new disks
(`/etc/udev/rules.d/99-iscsi-command-timeout.rules`) and the sysfs `timeout` of attached ones. All of it takes effect at
once, logs nothing out and leaves the VM's own disks alone. The reasoning and the trade-off are in the
[CSI README](../../infrastructure/base/truenas-csi/README.md#a-truenas-reboot-is-not-a-pause).

- `yarn nx run resource-k8s:iscsi` applies it to the running node. Idempotent; it does not reboot the VM.
- `yarn nx run resource-k8s:iscsi/verify` changes nothing and prints PASS or FAIL for: `iscsiadm` and `iscsid` installed,
  `iscsid` running, `iscsi_tcp` loaded, the initiator name, the replacement timeout in `iscsid.conf` and on every live
  session, the command timeout in the udev rule and on every attached iSCSI disk, and TCP 3260 and 443 from the node to `truenas/ip`. It exits non-zero when any item fails. After the portal cutover run it with `TRUENAS_ISCSI_PATH=storage` (needs `STORAGE_LINKS_CABLED=confirmed`): it then checks TCP 3260 on `192.168.20.1` and that every live session connects there.
- The IQN is `iscsi_initiator_name` in `src/deployment/vars/iscsi.yml`. The StorageClass allows only that name
  (`iscsi.initiators` in `infrastructure/base/truenas-csi/helm-release.yaml`), so the two must stay equal; a unit test
  checks it. A rebuilt VM gets the same name back.

### Deploy on a node that has volumes

`yarn nx run resource-k8s:deploy` and `yarn nx run resource-k8s:reset` work on a node whose pods have iSCSI volumes. After
`kubeadm reset` has stopped the pods, `src/deployment/tasks/iscsi-detach.yml` waits until nothing uses the iSCSI disks.
Then it logs the node out of all of them. The zvols on TrueNAS and their data stay.

A node that gets its address by DHCP can hang in the reboot without this logout: systemd drops that address early in the
shutdown, and then the node still reads the disks. k8s-main has a static address, which stays.

If a disk is still in use after 5 minutes, the run stops with `Still in use, so not detached: /dev/sdb`. The cluster is
gone by then, but every volume is still attached and the node does not reboot. Find the processes that still have the disk
mounted, stop them, and run the deploy again:

```sh
ssh root@<k8s/ip> 'grep -l " /dev/sdb " /proc/[0-9]*/mountinfo'
```

## Adding a worker node

Open UDP port 8472 between the nodes before a second node joins. Flannel carries pod traffic between nodes on it, and the [home guard](../../infrastructure/base/home-guard/README.md) drops every packet on that port that arrives on a home network interface (`eth*`). A node whose pod traffic reaches the first node through an `eth*` interface loses its pod network until the rule allows that source. Change `guard.nft` in the same pull request that adds the node: put an `ip saddr` accept for the node's address before the 8472 line, and look for new interface names the guard's `eth*` and `en*` patterns would match.

The guard is a DaemonSet that tolerates every taint, so a new node runs its own copy from the moment it registers.

## Kernel limits

The node allows each user 8192 inotify instances (`fs.inotify.max_user_instances`, see `vars/kernel-limits.yml`), where the
kernel default is 128. The container runtime takes one as root for every container, so the default runs out as pods are
added, and an app then fails to restart with `EMFILE: too many open files, watch`. `src/deployment/tasks/kernel-limits.yml`
writes `/etc/sysctl.d/90-inotify.conf`, which holds that one setting, and applies it at once, with no restart. It stops
before any change if the file also holds another setting. `prepare.yml` (fresh deploy and worker
nodes), `playbooks/kernel-limits.yml` and [`resources/firstmate-vm`](../firstmate-vm/README.md#inotify-limit-for-container-tests)
share it.

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
`unset OP_SERVICE_ACCOUNT_TOKEN` first.

- `yarn nx run resource-k8s:kernel-limits` applies it to the running node. Idempotent.
- `yarn nx run resource-k8s:kernel-limits/verify` changes nothing and prints PASS or FAIL for the live value and the file. It
  also prints an estimate of the instances root holds: it counts open descriptors, so a shared one counts twice. It exits
  non-zero when either check fails.

## Storage network

The node reaches the NAS for iSCSI over its own network: VLAN 20, `192.168.20.0/29`, the NAS at `.1` and this node at `.2`, no gateway and no DHCP. Until now both sat on one flat network, so a UniFi firewall rule could not filter iSCSI. The pieces are in [apps/unifi](../../apps/unifi/README.md) (the VLAN and the switch ports), [apps/pve](../../apps/pve/README.md#12-storage-bridge-tasksstorage-bridgeyml) (the bridge `vmbr1` over pve-next's spare port), [apps/truenas](../../apps/truenas/README.md#storage-network) (the NAS address and portal) and here (the node's second NIC and address). The order, the cutover of the CSI driver and the rollback are in [`infrastructure/base/truenas-csi`](../../infrastructure/base/truenas-csi/README.md).

**Cabled, and in use.** The pve-next spare port was cabled on 2026-12-15 (its switch port is in [`apps/unifi/src/storage/ports.json`](../../apps/unifi/src/storage/ports.json)). Everything on this page up to the address needs no cable, because a virtio NIC is up whether or not the bridge behind it has a link. Reaching the NAS needs the NAS port and the pve-next spare port plugged into the switch, and the checks for that run only when the captain sets `STORAGE_LINKS_CABLED=confirmed`; they print `PAUSED` otherwise. The NAS's main port must have its fixed address first: see [Before the second cable](../../infrastructure/base/truenas-csi/README.md#before-the-second-cable).

| Step                                | Needs the cable     | How                                                                                               |
| ----------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| Add the NIC to the running VM       | No                  | `yarn nx run resource-k8s:vm-plan`, read it, then `yarn nx run resource-k8s:vm-apply`             |
| Address the NIC (`192.168.20.2/29`) | No                  | `yarn nx run resource-k8s:storage-network`                                                        |
| Check the node side                 | The NAS checks only | `STORAGE_LINKS_CABLED=confirmed yarn nx run resource-k8s:storage-network/verify`                  |
| Check iSCSI on the storage address  | Yes                 | `TRUENAS_ISCSI_PATH=storage STORAGE_LINKS_CABLED=confirmed yarn nx run resource-k8s:iscsi/verify` |

**Never use `provision` for this.** `provision` runs the deploy playbook, which resets kubeadm. `vm-plan` and `vm-apply` run Terraform only:

- `vm-plan` plans, prints the change and checks it ([`scripts/plan-check.ts`](scripts/plan-check.ts)). It passes when the plan adds the one NIC (id 1, `vmbr1`, the fixed MAC) to the VM in place, and prints `Nothing to change` once the VM has it. It fails on a destroy or replace of the VM, any other attribute that changes, a changed bridge or model of the first NIC, or any other resource, and prints each. It changes nothing.
- `vm-apply` plans again, runs the same check and applies that exact saved plan. It does not run the pve-prepare, provision or deploy playbooks.
- The [Terraform state](#terraform-state) of the VM has to be in the shared state bucket.

**The address.** [`tasks/storage-network.yml`](src/deployment/tasks/storage-network.yml) writes `/etc/netplan/60-storage.yaml`: the NIC is matched by its MAC (`storage_nic_mac`, which `provision.tf` reads for `local.storage_mac`), so the kernel's name for it does not matter. It carries `192.168.20.2/29` only: no gateway, no DNS, no routes, `optional: true` so boot does not wait for it. The file is checked with `netplan generate`, put back when that fails, and applied with `networkctl reload`, which configures the new link without restarting the first NIC (`netplan apply` would). A fresh deploy gets the same tasks from `prepare.yml`. MTU stays 1500: UniFi, `vmbr1` and the NAS port change together or not at all.

**Verify.** `storage-network/verify` ([`playbooks/verify-storage-network.yml`](src/deployment/playbooks/verify-storage-network.yml)) prints PASS or FAIL for the NIC by MAC, the netplan file, exactly `192.168.20.2/29` on it, no default route and no route but its own subnet through it, and the default route still on the first NIC. With the cable confirmed it also pings the NAS and checks TCP 3260 from the storage address.

Unconfirmed: that the telmate provider adds a NIC to a running VM in place (hot-plug) and shows no other diff on
pve-next, where `vm-plan` refuses and says what differs if it shows anything else, and that the cloud image renders
netplan with `systemd-networkd`, which `networkctl reload` assumes.

**Rollback.** Remove the `network` block with `id = 1` from `provision.tf` and run `vm-plan`: it will refuse (a removed NIC), so remove the NIC on pve-next with `qm set 120144 --delete net1` and delete `/etc/netplan/60-storage.yaml` on the node, then `networkctl reload`.

## Memory

The VM has 24 GiB. It had 64 GiB, the old container's limit, and the guest filled most of it with page cache that pve-next could not take back. Over 27 days of node metrics it used 6.8 GiB at its worst sustained moment and 21 GiB at the single worst container working-set peak, so 24 GiB leaves room for both. The memory that this frees is what lets [`resources/firstmate-vm`](../firstmate-vm/README.md) fit on the host.

Lowering the memory of a running VM needs a stop and a start, because memory hotplug is not enabled. The cluster has one node, so everything is down for those minutes. Change the live VM first and merge this file after, so a later `provision` finds nothing to change:

1. Check that Flux and the pods are healthy, and avoid 03:30 UTC (the pg_dump) and 04:30 UTC (the Velero run). On pve-next, `qm config 120144 | grep -E 'memory|balloon|hotplug|numa'` shows the current values.
2. Optional, with no downtime: `echo 'balloon 24576' | qm monitor 120144` takes the guest down to 24 GiB now. The setting reverts when the VM restarts.
3. `qm shutdown 120144`, then `qm set 120144 --memory 24576`, then `qm start 120144`.
4. Check `qm config 120144`, `free -g` in the guest, `kubectl get nodes` and `kubectl get pods -A`.

To roll back, stop the VM, run `qm set 120144 --memory 65536`, start it, and set `memory` in `provision.tf` back to `65536`.

The VM's minimum memory (`balloon`) is 16 GiB: when the host runs short, Proxmox can take the guest down to that.
`provision.tf` states it, because the provider otherwise sends 0, which turns ballooning off.

An apply that changes the VM in place never restarts or shuts it down: `provision.tf` sets `automatic_reboot = false`
(the provider defaults it to on) and `vm_state = "running"`. Nor does an apply replace it: `prevent_destroy` makes a
plan that would destroy the VM fail, such as after a changed `k8s/ip` or `vmTemplateId`. To rebuild the VM,
remove that line by hand.

An apply of a change that needs a restart fails instead:

- A cloud-init value (nameserver, gateway, user, user-data file) is refused before anything is sent, so nothing is
  pending and a restart would change nothing. Make the change on pve-next with `qm set` (for example
  `qm set 120144 --nameserver "<servers>"`); it takes effect at the VM's next start.
- Another setting may already be on Proxmox, pending until the VM is next stopped and started. `qm pending 120144` shows
  it, and `qm set 120144 --revert <setting>` drops it.

## Migrating from the LXC container (CT 20144) - done

> **Historical record.** The cut-over has happened: `k8s-main` runs as the VM, and the node object and PVCs in the cluster
> keep their original creation dates, so the etcd restore carried across. The steps below are kept as the record of what was
> done and as the rebuild path for a fresh VM. Two things changed after the cut-over: the Home Assistant PostgreSQL volume
> and the other volumes moved from NFS to TrueNAS iSCSI, so `/mnt/data/home-assistant-postgres` and the local PV
> `home-assistant-postgres-pv` (now `Released`) are no longer used; and the container CT 20144 was destroyed on 2026-12-15,
> so there is no container to stop in a rebuild or to start in a [rollback](#rollback).

The cluster's objects (PVCs and the NFS paths they bind to, Secrets, the Sealed Secrets key, Flux state) live in etcd.
The NFS provisioner names each volume directory after the PVC's UID, so an **empty** new cluster would create new, empty
directories and leave the existing data orphaned. The migration therefore carries etcd and the PKI across
(`--restore`), and Flux then simply reconnects to the same cluster.

### Before: save state (container still running)

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
`unset OP_SERVICE_ACCOUNT_TOKEN` first.

1. `OP_VAULT=home-ops yarn nx run resource-k8s:backup` saves an etcd snapshot and `/etc/kubernetes/pki` to
   `resources/k8s/._secrets/<env>/backup/` (git-ignored, private keys: never print, commit or share it). Check that
   both files exist and are not empty. Keep a copy in 1Password.

   The CronJob [`etcd-backup`](../../infrastructure/base/etcd-backup/README.md) saves the same two files every 6 hours to
   Backblaze. Use it when the by-hand copy is old or missing: download the newest into `._secrets/<env>/backup` with
   the [protected download](../../infrastructure/base/etcd-backup/README.md#download-the-newest-copy), which stages it
   in a new folder and replaces the pair you have only after both files check. A
   planned rebuild still takes the by-hand backup just before the cut-over, so nothing written since the last run is lost.

2. Copy the one volume that lives on the node's own disk, `/mnt/data/home-assistant-postgres` (local PV
   `home-assistant-postgres-pv`, 20Gi), to the NAS or your machine. Stop the `home-assistant-postgres` StatefulSet first
   (`kubectl scale statefulset home-assistant-postgres --replicas=0`), then
   `rsync -a root@<k8s/ip>:/mnt/data/home-assistant-postgres/ <destination>/`. Run `pct config 20144` on the old host
   first: if `/mnt/data` is a bind mount from the Proxmox host, the data is already off the container.
3. Confirm nothing else is on the node's disk: `kubectl get pv` should show only `nfs` volumes plus that local PV.
4. Confirm the Proxmox settings: `vmTemplateId` in `scripts/node.ts` is a free ID in the cluster, `pve-next/host`
   and `pve-next/password` are set, and the computer [trusts pve-next's certificate](#the-proxmox-certificate).

### Cut over

5. On pve-next: `pct shutdown 20144` then `pct set 20144 --onboot 0`. The VM takes the same address, so the container
   must not start again by accident. Skip this step in a rebuild, because the container is gone.
6. Check that the shared Terraform state holds no container (provision refuses to run while the state tracks an LXC, since
   applying it would destroy the container).
7. `OP_VAULT=home-ops yarn nx run resource-k8s:provision --restore`. It reads `etcd-snapshot.db` and `pki.tar.gz` from that folder. It takes the pve-prepare, Terraform and deploy steps
   above, and restores etcd and the PKI before `kubeadm init`. Without `--restore` you get an empty cluster.
8. Restore the postgres directory onto the VM before the pod starts it empty: `rsync -a <source>/ root@<k8s/ip>:/mnt/data/home-assistant-postgres/`,
   then `chown -R` to the uid the pod runs as if the copy changed it, and scale the StatefulSet back to 1.
9. Reconnect Flux: `OP_VAULT=home-ops yarn nx run resource-fluxcd:provision` (idempotent, re-applies the controllers from git).
   Flux then reads the branch that `clusters/production/default/gotk-sync.yaml` names, normally
   [`flux-manifests`](../../README.md#flux-manifests-branch).
   The `flux` CLI must be of the same minor release as the version at the top of
   `clusters/production/default/gotk-components.yaml`: a newer minor release refuses to install it.
   Always pass `-n default` to `flux` commands; see [resources/fluxcd/AGENTS.md](../fluxcd/AGENTS.md).
10. Run `yarn nx run pve:deploy-observability`, `yarn nx run pve:deploy-metrics` and `yarn nx run pve:deploy-guest-observability`
    so the host and the guest send logs and metrics to the new node.

### Verify

- `kubectl get nodes` shows `k8s-main` `Ready`, with the same `kubectl get pvc -A` as before (all `Bound`).
- `flux get kustomizations -n default` and `flux get sources git -n default` are `Ready`. The Git revision is the newest
  commit of `flux-manifests`. Its `Source-Commit:` names the commit it copies: one of `main`, or, for a
  copy published before a pull request merged, one of that pull request.
- `kubectl get pods -A` settles.
- `kubectl get sealedsecrets -A` shows no `Unseal` errors (the controller found its old key in etcd).
- On the VM: `systemctl is-active iscsid multipathd` is `active`, `cat /etc/iscsi/initiatorname.iscsi` prints the
  node's IQN (this is the value a TrueNAS iSCSI target must authorise), `lsmod | grep iscsi_tcp` finds the module.
- `qm agent 120144 ping` succeeds on pve-next.
- Home Assistant and its database come back with their data.

### If a restore does not take

If `kubeadm init` fails after the restore, use the [rollback](#rollback) first. The VM backup has every object, and the
volumes keep the data they have now. Use the steps below when no VM backup works.

The data is not in the cluster. Each PVC on `truenas-iscsi` has its own zvol under `fast/k8s` on TrueNAS, and it stays
there. But an empty cluster does not have two things that only etcd holds:

- **The PVs** say which zvol belongs to which PVC. Without them, every app gets a new, empty zvol.
- **The Sealed Secrets keys** open the secrets in git. The CSI driver needs one of those secrets to reach TrueNAS.

So read both from the etcd snapshot, and put them into an empty cluster before you connect Flux.

Do not point a PV at the old directories on the Synology (`/volume1/k8s-data` and `/volume1/k8s-data-production`). They
stopped changing on 2026-12-11, when the volumes moved to TrueNAS.

1. Get the newest copy: if the folder has no copy or an old one, use the
   [protected download](../../infrastructure/base/etcd-backup/README.md#download-the-newest-copy) into
   `resources/k8s/._secrets/production/backup`.
   Read the snapshot on your machine, with Docker and `jq`. This starts a private copy of etcd and of the API server, and
   writes `volumes.json` and `sealing-keys.json`. `sealing-keys.json` holds private keys: never print, commit or share it.
   Stay in this directory for all the steps. The node must have `kubeadm`. If the VM is new, do step 3 first.

   ```sh
   cd resources/k8s/._secrets/production/backup
   umask 077
   ssh root@<k8s/ip> 'kubeadm config images list --kubernetes-version "$(kubeadm version -o short)"' > images.txt
   etcd=$(grep /etcd: images.txt)
   api=$(grep /kube-apiserver: images.txt)
   openssl genrsa -out reader.key 2048
   echo "$(openssl rand -hex 24),reader,reader,system:masters" > reader.csv

   docker network create old-state
   docker run --rm -v "$PWD:/backup:ro" -v old-etcd:/data "$etcd" \
     etcdutl snapshot restore /backup/etcd-snapshot.db --data-dir /data/etcd
   docker run -d --name old-etcd --network old-state -v old-etcd:/data "$etcd" \
     etcd --data-dir /data/etcd --listen-client-urls http://0.0.0.0:2379 --advertise-client-urls http://old-etcd:2379
   docker run -d --name old-api --network old-state -p 127.0.0.1:16443:6443 -v "$PWD:/backup:ro" "$api" \
     kube-apiserver --etcd-servers=http://old-etcd:2379 --cert-dir=/tmp --token-auth-file=/backup/reader.csv \
     --service-account-issuer=https://old-state --service-account-key-file=/backup/reader.key \
     --service-account-signing-key-file=/backup/reader.key
   old() {
     kubectl --kubeconfig /dev/null --server https://127.0.0.1:16443 --insecure-skip-tls-verify \
       --token "$(cut -d, -f1 reader.csv)" "$@"
   }
   until old get --raw /readyz > /dev/null 2>&1; do sleep 2; done

   old get pv -o json | jq '.items |= [.[]
     | select(.spec.csi.driver == "csi.truenas.io" and .status.phase == "Bound")
     | {apiVersion, kind, metadata: {name: .metadata.name, annotations: .metadata.annotations}, spec}
     | del(.spec.claimRef.uid, .spec.claimRef.resourceVersion)]' > volumes.json
   old get secrets -n default -l sealedsecrets.bitnami.com/sealed-secrets-key -o json | jq '.items |= [.[]
     | {apiVersion, kind, type, data, metadata: (.metadata | {name, namespace, labels})}]' > sealing-keys.json

   docker rm -f old-api old-etcd
   docker volume rm old-etcd
   docker network rm old-state
   rm reader.key reader.csv images.txt
   ```

2. Check both files. The first command must print 1 or more. The second must print a line for each PVC in
   [this table](../../infrastructure/base/truenas-csi/README.md#current-volumes-that-the-limits-affect), and one for
   `data-home-assistant-postgres-0`. `home-assistant-config` is not in the list, because its PV is in git.

   ```sh
   jq '.items | length' sealing-keys.json
   jq -r '.items[] | [.spec.claimRef.name, .spec.capacity.storage, .metadata.name] | @tsv' volumes.json | sort
   ```

   If a line is missing, [add that volume](#if-the-snapshot-does-not-have-everything) before you go on.

3. Get an empty cluster: run `OP_VAULT=home-ops yarn nx run resource-k8s:deploy`, without `--restore`. The node may still have
   volumes attached. The deploy [detaches them](#deploy-on-a-node-that-has-volumes) first.

4. Put the keys and the PVs into the empty cluster:

   ```sh
   export KUBECONFIG="$PWD/../.kube/config"
   kubectl apply -f sealing-keys.json -f volumes.json
   ```

5. Do steps 9 and 10 of [Cut over](#cut-over). Flux makes the PVCs, and each one takes the PV that names it.
6. Check that every PV is `Bound`, then go through [Verify](#verify):

   ```sh
   kubectl get -f volumes.json
   ```

   If an app has no data, [repair its volume](#if-an-app-has-an-empty-volume-or-its-zvol-is-gone).

7. Delete `volumes.json` and `sealing-keys.json`.

#### If the snapshot does not have everything

**A volume is missing.** It is newer than the snapshot. Its zvol is on TrueNAS, so find it there by size and creation time.
Run this as root on TrueNAS:

```sh
zfs list -t volume -r -o name,volsize,creation fast/k8s
```

If two zvols look the same, read their files. This mounts a clone, so the zvol itself does not change:

```sh
zfs snapshot fast/k8s/<zvol>@look && zfs clone fast/k8s/<zvol>@look fast/k8s/look && udevadm settle
mkdir -p /tmp/look && mount -o ro,noload /dev/zvol/fast/k8s/look /tmp/look && ls -la /tmp/look
umount /tmp/look && zfs destroy fast/k8s/look && zfs destroy fast/k8s/<zvol>@look
```

Then add the volume to `volumes.json` on your machine, with at least the size that git asks for:

```sh
add() {
  jq --arg pvc "$1" --arg size "$2" --arg zvol "$3" '.items += [{apiVersion: "v1", kind: "PersistentVolume",
    metadata: {name: $zvol, annotations: {"pv.kubernetes.io/provisioned-by": "csi.truenas.io"}},
    spec: {storageClassName: "truenas-iscsi", accessModes: ["ReadWriteOnce"], capacity: {storage: $size},
      persistentVolumeReclaimPolicy: "Retain", claimRef: {namespace: "default", name: $pvc},
      csi: {driver: "csi.truenas.io", volumeHandle: ("fast/k8s/" + $zvol), fsType: "ext4"}}}]' \
    volumes.json > volumes.new && mv volumes.new volumes.json
}
add <pvc> <size, such as 5Gi> <zvol, such as pvc-...>
```

**The snapshot is from before 2026-12-12.** Never use it with `--restore`: its PVs are the old Synology ones, so the apps
start on the old data. Here it gives an empty `volumes.json`, so add every volume as above. Its keys still open every secret
that was sealed before it. Seal a newer secret again, as below.

**No snapshot can be read.** Start with `echo '{"apiVersion": "v1", "kind": "List", "items": []}' > volumes.json`, add every
volume as above, and leave the keys out of step 4. After step 5 nothing in git opens, so seal every secret again for the new
key. Run these two commands from the root of the repository, then commit and merge:

```sh
OP_VAULT=home-ops yarn nx run resource-sealed-secrets:provision
OP_VAULT=home-ops yarn nx g @ha/secrets:seal production
```

The second command does not seal the license database export's token, which is not in 1Password. Seal it on its own, see
[License database backup](../../deployments/production/license-db-backup/README.md#token).

#### If an app has an empty volume, or its zvol is gone

A volume is empty when its PV was not there before Flux connected. A zvol is gone when the pod waits in
`ContainerCreating`, and its events say `volume fast/k8s/pvc-... not found`. Repair one app at a time.

1. Pause the app, so nothing starts it or makes its PVC before the data is back.
   [`volumes.sh`](../../infrastructure/base/truenas-csi/migration/volumes.sh) has the workload and the Flux Kustomization of
   each PVC. Suspend `default` too: it is the parent, and it undoes the suspend of the others.

   ```sh
   kubectl patch kustomization default <kustomization> -n default --type merge -p '{"spec":{"suspend":true}}'
   kubectl scale <workload, such as deployment/golinks> -n default --replicas=0
   ```

   An operator runs the workloads of `victoria-metrics-data` and `victoria-logs-data`, and starts them again. Before you
   scale one, set `spec.paused` to `true` on its VMSingle or VLSingle.

   Wait until the pods of the app are gone, and check that the pause held. A round of `default` that was already running
   undoes it, for example right after you resumed another app. If a pod stays for more than a minute, a line does not say
   `true`, or the workload is not at 0, do this step again.

   ```sh
   kubectl get kustomization default <kustomization> -n default -o custom-columns=NAME:.metadata.name,SUSPENDED:.spec.suspend
   kubectl get <workload> -n default
   ```

2. Get the data back:

   - **The volume is empty:** make sure that the old zvol is in `volumes.json` and apply that file again. Then make the PVC
     again, as below. It takes the old zvol.
   - **The zvol is gone, and the PVC is [in the Velero scope](../../infrastructure/base/velero/README.md#what-is-in-scope):**
     delete the PVC, and [restore it](../../infrastructure/base/velero/README.md#velero-volumes) from last night's backup.
     Velero skips a PVC that exists, and still says `Completed`. So check that `kubectl -n velero get datadownloads` has a
     `Completed` line for this restore.
   - **The zvol of the Home Assistant database is gone:** delete the PVC, and scale `statefulset/home-assistant-postgres` to
     1 to get an empty database. Wait until the log of `home-assistant-postgres-0` says `PostgreSQL init process complete`.
     Then [restore the newest dump](../../infrastructure/base/velero/README.md#home-assistant-database).
   - **Any other zvol is gone:** TrueNAS copies every zvol to `tank/replicas/fast-k8s` each night, under the same name. Make
     the PVC again, as below, to get a new, empty zvol. Then copy the data into it, as root on TrueNAS. `zfs recv` cannot do
     this, because both zvols are encrypted.

     ```sh
     dd if=/dev/zvol/tank/replicas/fast-k8s/<old zvol> of=/dev/zvol/fast/k8s/<new zvol> bs=1M status=progress
     ```

   This makes a PVC again. Once it is `Bound`, `VOLUME` in the last line is the name of its zvol:

   ```sh
   kubectl get pvc <pvc> -n default -o json | jq '{apiVersion, kind, spec: (.spec | del(.volumeName)),
     metadata: (.metadata | {name, namespace, labels,
       annotations: (.annotations | with_entries(select(.key | startswith("meta.helm.sh/"))))})}' > pvc.json
   kubectl delete pvc <pvc> -n default
   kubectl apply -f pvc.json
   kubectl get pvc <pvc> -n default
   ```

3. Start the app again, and check its data:

   ```sh
   kubectl scale <workload> -n default --replicas=1
   kubectl patch kustomization default <kustomization> -n default --type merge -p '{"spec":{"suspend":false}}'
   ```

   If you paused a VMSingle or VLSingle, set its `spec.paused` back to `false`.

`home-assistant-config` is not a zvol. It is the NFS dataset `fast/nfs/home-assistant-config`. If it is gone, bring it back on
TrueNAS from its ZFS snapshots, or from the nightly copy in `tank/replicas/fast-nfs`.

### Rollback

There is no old container to go back to: CT 20144 was destroyed on 2026-12-15. To go back to `pve-next` after the move, use the
[move back first](#moving-the-vm-to-pve-node-2) steps, which keep the writes made since the move. The restore below is the last
resort: it restores the VM from its own nightly backup and drops everything written since that backup. The [`daily-pbs` job](../../apps/pve/README.md#6-backup-job-tasksbackup-jobyml) saves it at 21:00 to the
`pbs-nas` storage.

The restore brings back the node's disk and the VM's settings as they were at the backup: etcd with every Kubernetes
object, the PKI and the installed packages. The volumes are on TrueNAS, so they keep the data they have now. The cluster is
down from step 4 until the VM runs again.

Run the `pvesm`, `vzdump`, `qm` and `qmrestore` commands as root on pve-next. Keep the VM running until steps 1 to 3 have
worked.

1. Find the backup: `pvesm list pbs-nas --vmid 120144`. The time in the name is UTC. Take the newest one from before the
   problem, and none older than `2026-12-12`: those are from before the volumes moved to TrueNAS.
2. Check that it can be read: `pvesm extractconfig <backup>`, with the whole name from step 1 (`pbs-nas:backup/vm/...`). It
   prints the VM settings in the backup. If it fails, stop here. The backups are encrypted, so the usual cause is the
   [key](../../apps/pve/README.md#restoring-guests-from-the-old-backups). Compare the output with `qm config 120144` and
   note what differs: a backup from before the resize has 64 GiB of [memory](#memory), and an old one can lack the
   [storage NIC](#storage-network).
3. Save the current state, so you can come back to it: `vzdump 120144 --storage pbs-nas --mode snapshot --protected 1`.
   Without `--protected 1`, the daily prune removes it once that day has a newer backup. When you no longer need it, run
   `pvesh set /nodes/pve-next/storage/pbs-nas/content/<saved backup> --protected 0`, and the prune removes it.
   If the API server still answers, also run `kubectl get pv --sort-by=.metadata.creationTimestamp`. The restored cluster
   does not know a volume that is newer than the backup. Flux then claims an empty one in its place, and the data stays in
   the old zvol on TrueNAS. Take a newer backup, or
   [restore that volume](../../infrastructure/base/velero/README.md#restore) afterwards.
4. `qm shutdown 120144`, or `qm stop 120144` if it hangs.
5. `qmrestore <backup> 120144 --storage local-lvm --force`. This replaces the VM's disk. If it fails half way, fix the cause
   and run it again: the backup is not changed.
6. Put back the settings you noted in step 2, for example `qm set 120144 --memory 24576`.
7. `qm start 120144`, then go through [Verify](#verify). Flux brings the cluster up to the current commit on its own.

PBS copies the backups to an offsite datastore too. pve-next has no storage entry for that one, so add it before you can
restore from it.

**The backups of CT 20144 are not a rollback.** PBS still has them, the last one from 2026-12-14. Their etcd is from the
cut-over on 2026-12-10, before the volumes moved, so the cluster would start on the old NFS copies and lose everything
written since 2026-12-11. The container also cannot run the iSCSI initiator. Use them only to read an old file:
`pct restore <free ID> <backup> --storage local-lvm --onboot 0`, then `pct mount <free ID>`. Never start that container
while the VM runs, because it has the same address.

These commands were run on a disposable Proxmox VE 9 host with a small test VM, not on pve-next.

## Not in scope

Moving volumes to TrueNAS, the iSCSI StorageClass, and the TrueNAS CSI driver itself (pull request 1200:
https://github.com/andrew-codes/home-ops/pull/1200). This change only makes the node able to run them; PR 1200 depends
on it.
