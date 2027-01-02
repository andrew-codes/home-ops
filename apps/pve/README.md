# pve

Provisions `pve-next`, the physical Proxmox VE 9.3 hypervisor that replaces the old
`pve` host and, once the guests are restored onto it, underpins the whole home lab.
It also sets up any other Proxmox VE 9.x node the operator installs: see
[Adding another node](#adding-another-node). Without `PVE_NODE` every target configures
`pve-next`, as it always did. Nothing signs in with the old host's 1Password entries, but other
apps still read `proxmox/ssh-key/public`, `proxmox/nameserver` and `proxmox/vm-template-id` for
the guests they make. Nothing here changes any of them - see [Secrets](#secrets).

The decisions are unit tested, the tasks are run against stand-in commands and in a Debian trixie
container, and the playbooks are syntax-checked.
[Status: what has run](#status-what-has-run) below lists recorded runs and observed results.

## Start-to-finish guide

The `nx` commands read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that
cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

1. **Bare-metal ISO install of Proxmox VE 9.3** (out of scope for this automation - do
   it by hand following [Proxmox's own installer docs](https://pve.proxmox.com/pve-docs/pve-admin-guide.html#chapter_installation)).
   Choose DHCP, set the host name to `pve-next`, and note the root password for
   1Password. Nothing here sets an IP address.
2. **BIOS and hardware.** Install the RTX 5080 and enable the IOMMU (VT-d or AMD-Vi) and
   Above 4G Decoding, with CSM off - see
   [Manual steps](#manual-steps-that-cannot-be-automated).
3. **Create the 1Password entries this automation reads** - see [Secrets](#secrets).
4. **Install `sshpass`** on the machine that runs the deploy. Ansible needs it to log in
   with the root password on a host that no operator key logs in to yet.
5. **Run `yarn nx run pve:deploy`** - see [Deploying](#deploying). Not from an agent session,
   see [AGENTS.md](AGENTS.md).
   To prepare only the GPU, before or without the rest, run
   `OP_VAULT=home-ops yarn nx run pve:deploy-gpu` instead - see
   [Running it](#running-the-gpu-preparation).
6. **Reboot from the console** - required for the IOMMU, vfio and kernel command line
   changes to take effect, and a manually supervised step. It takes down every guest on
   pve-next. Then run `OP_VAULT=home-ops yarn nx run pve:verify-gpu` to
   [verify the GPU binding](#verify-after-the-reboot).
7. **Restore the guests** from the PBS storage this automation registers. k8s-main is the
   exception: it is rebuilt as a VM, not restored, by following
   [resources/k8s/README.md](../../resources/k8s/README.md). The old backups are encrypted: copy the key first, see
   [Restoring guests from the old backups](#restoring-guests-from-the-old-backups).
8. **Run `yarn nx run pve:deploy-observability`** once k8s-main is up, so the host's logs, NVMe
   health, trim and metrics reach the cluster - see
   [Observability](#10-observability-tasksobservabilityyml-taskslogsyml). `yarn nx run pve:deploy-metrics`
   runs the metric server step alone - see [Metrics](#11-metrics-metricsyml).

## Adding another node

`PVE_NODE` names the 1Password item of a node other than `pve-next`. The only item the repository
knows is `pve-node-2`, the second hypervisor:

```bash
PVE_NODE=pve-node-2 PVE_NODE_RESERVATION=confirmed OP_VAULT=home-ops yarn nx run pve:deploy
PVE_NODE=pve-node-2 OP_VAULT=home-ops yarn nx run pve:deploy-observability  # after k8s-main is up
PVE_NODE=pve-node-2 OP_VAULT=home-ops yarn nx run pve:deploy-metrics
```

Not from an agent session ([AGENTS.md](AGENTS.md)). Without `PVE_NODE`, or with `PVE_NODE=pve-next`,
each of the three targets configures `pve-next` from the `pve-next` item as before. Any other value
is refused, so a typo never deploys to `pve-next`, and so is a blank `PVE_NODE`. `deploy-gpu` and `verify-gpu`
are `pve-next`'s: they refuse a `PVE_NODE` other than `pve-next` before they read a host, instead of ignoring it
and acting on `pve-next`. `probe-storage`, `deploy-storage` and `verify-storage` act on the
node `PVE_NODE` names as well, and without it on `pve-next` exactly as before. `deploy-storage-guard` is `pve-next`'s only: it refuses a `PVE_NODE` other than `pve-next` before it reads a host, since the guard repairs the I226-V alone. `verify-node-ready` is the check that
a node other than `pve-next` can take k8s-main: it runs `verify-storage`'s checks, the snippet k8s-main boots with,
and prints the negotiated speed of each port. It refuses `pve-next`. `deploy-observability` and `deploy-metrics`
check the host name the same way `deploy` does.

1. **Install Proxmox VE 9.3.1 from the ISO** with the final host name, no guests, and the default ext4
   layout with LVM-thin. Nothing else is set by hand: the rest is this deploy. The installer writes the
   management bridge with a fixed address even when it prefilled the fields from DHCP, and the first
   `deploy` reloads the bridge as DHCP.
2. **Save the node in 1Password** (vault `home-ops`), item `pve-node-2`: `hostname` (the host name
   given in the installer), `host` (the address the deploy connects to) and `password` (the root
   password). None of them is written in this repository. Then save the node's SSH host key with
   `scripts/bin/save-host-key pve-node-2`, which asks you to compare it on the node's own screen. Every
   target signs in only to the node that holds [the saved key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes).
3. **Reserve the node's address on the router** before the first deploy, so the lease the node gets at the
   reload is the address in its item. First save the router's certificate fingerprint in 1Password, item
   `unifi`, field `tls-fingerprint`, copied from the controller's own certificate page (see
   [Checking the cluster](#checking-the-cluster)): the command trusts only that saved value and needs no
   `UNIFI_TLS_FINGERPRINT`. Then run
   `UNIFI_NODE_ADDRESS=apply PVE_NODE=pve-node-2 OP_VAULT=home-ops yarn nx run unifi:node-address-apply`
   (the node must have been on the network once, which the installer did). It reads `host` from both
   items, refuses an ambiguous or held address and an address that is the network's gateway, network or
   broadcast address, writes nothing then, and reads each reservation back; run it without
   `UNIFI_NODE_ADDRESS=apply` to see its plan only. Only when the read-back passes set
   `PVE_NODE_RESERVATION=confirmed`: `deploy` of a node stops without it, before it contacts the node;
   without the reservation the reload can move the node and the play stops waiting on the old address,
   see [Network](#9-network-tasksnetworkyml).
4. **Activate the node's metrics and NVMe health alerts** (from Andrew's MacBook Pro, with `OP_VAULT=home-ops` set). For `pve-node-2` this step needs only read access: 1Password reads and read-only cluster access, the kubeconfig from the read-only item used inside process substitution. A vault write is needed only to fill a future node's field, which the 1Password approval prompt covers. `PVEExpectedNodeMetricsMissing` and the node's `PVENVMeHealthMetricsMissing` stay quiet until the node's private name is in the sealed secret `pve-expected-nodes`, but sealing the name does not build the rules. The same holds for the `pve:expected_node` record, which keeps the node on the Hardware health dashboard's `pve NVMe reports` panel while it is silent. The rules and the record need a field in the secret, a line in each of them in [`pve-expected-nodes-vmrule.yaml`](../../deployments/production/pve-expected-nodes/pve-expected-nodes-vmrule.yaml) and its entry in `clusters/production/apps.yaml`, as that file's comments say. For `pve-node-2` all of it is already in place, so this step verifies it instead of creating it: (a) compare, without printing either value (for example by their hashes), the field `PVE_EXPECTED_NODE_2` of the 1Password item `pve-expected-nodes` with the `hostname` of the `pve-node-2` item; (b) check that `"pve-expected-nodes/PVE_EXPECTED_NODE_2"` is in `sealedSecretNames` of [`packages/configuration-1password`](../../packages/configuration-1password/src/index.ts) and that `pve-expected-nodes-sealed.yaml` is listed in `infrastructure/production/secrets/kustomization.yaml`; (c) after Flux applies the change, read back that both rules and the `pve:expected_node` record show the node's name (`kubectl get vmrule pve-expected-nodes -o yaml`) and that the Kustomization `pve-expected-nodes` is Ready. Step (c) is read-only: the kubeconfig comes from the read-only 1Password item `op://home-ops/k8s-firstmate-readonly/kubeconfig`, used only inside process substitution, and it only GETs the VMRule and the Kustomization. For another node, do the rules' and the record's steps first, then copy the node's `hostname` into the field (never type it), add the name to `sealedSecretNames` once the field has a value (a listed field with no value makes the generator fail), run `yarn nx g @ha/secrets:seal production`, commit the list line, the new `<item>-sealed.yaml` and the changed `kustomization.yaml` together, not the other re-sealed files, and do step (c) before the deploy. Only the 1Password approval prompt needs a person.
5. **Run the read-only checks** below.
6. **Run `deploy`** with `PVE_NODE=pve-node-2` and `PVE_NODE_RESERVATION=confirmed`. The play first checks
   that the machine at `host` is named `hostname`, so an address that reaches another machine, `pve-next`
   included, stops it before it changes anything.
7. **Storage for k8s-main.** Give the node its storage bridge and the check that it is ready for k8s-main, in the order of [the storage bridge](#12-storage-bridge-tasksstorage-bridgeyml): `probe-storage` (read-only) to choose the spare port, `deploy-storage` with `PVE_STORAGE_BRIDGE=apply`, then `verify-node-ready`. The snippet k8s-main boots with is written on the node by `resources/k8s`'s `snippet-node` target, and `verify-node-ready` checks that it is there.

**Read-only checks.** Before the first deploy, these confirm what the node will depend on. The read-back of both rules and the `pve:expected_node` record in step 4 (c) is one of them, read-only as that step describes:
the router's reservation for the node's port equals the item's `host`; the NAS answers as the UPS (NUT)
server on its port and admits the node's client (the node's [NUT client](#8-nut-ups-monitoring-tasksnut-clientyml)
runs a shutdown-capable monitor, so the shared UPS assumption must hold before it starts); and the
`nut` item's monitor account is the one the NAS knows. After `deploy-observability`, the node's logs and
host metrics are looked up in VictoriaLogs and VictoriaMetrics with `gcx` (`hostname` for logs, the `host`
label for `memory_memtotal`). What only a person can confirm or do: the UPS cable on the physical node,
the deploy commands themselves, and console access to recover the network.

A node gets the [version check](#0-proxmox-version-check-tasksversionyml) (any 9.x from 9.3),
[repositories](#1-package-repositories-tasksrepositoriesyml), [time zone](#2-time-zone-taskstimezoneyml),
[admin user and keys](#3-ssh-access-tasksshyml), the [LXC cgroup pass](#3c-lxc-cgroup-keys-taskslxc-cgroupyml),
the [NUT client](#8-nut-ups-monitoring-tasksnut-clientyml), the [network](#9-network-tasksnetworkyml) and
[SSH hardening](#3b-ssh-hardening-tasksssh-hardeningyml). `deploy-observability` adds its
[logs, NVMe health and trim](#10-observability-tasksobservabilityyml-taskslogsyml) and
`deploy-metrics` its [metrics](#11-metrics-metricsyml).

**What stays `pve-next`'s.** The profile of each node is in
[`vars/nodes/`](src/deploy/vars/nodes): `pve-next.yml` for a run without `PVE_NODE`, `member.yml` for a node.
It switches two settings, both on for `pve-next` and off for a node:

| Setting                    | What it turns on                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pve_node_gpu`             | [GPU passthrough](#7-nvidia-rtx-5080-gpu-passthrough-tasksgpu-passthroughyml); it fails on a host with no NVIDIA card |
| `pve_node_cluster_objects` | The datacenter objects: storages `nas-iso` and `pbs-nas`, job `daily-pbs`, the failure mail target and matcher        |

Joining a cluster replaces the joining node's `/etc/pve` with the cluster's, so the datacenter objects
are managed from `pve-next` only: a node's `deploy` does not create its own copies. The metric server is
a datacenter object too: `deploy-metrics` and `deploy-observability` manage it from `pve-next`, and from
a node only while the node is on its own, before it joins. A joined node leaves the shared entry to
`pve-next`, whose run always has it as the first host of its cluster. The storage bridge has no setting:
its own targets act on the node `PVE_NODE` names, and on `pve-next` without it. The port guard is `pve-next`'s only. Forming the cluster is its own step, [below](#joining-the-cluster).

**Addresses.** A node keeps DHCP with a router reservation, which is what `pve-next` does. The deploy
never writes a fixed address, so the reservation is what keeps the node's address.

**Root's key file.** On a Proxmox VE node `/root/.ssh/authorized_keys` can be a link into
`/etc/pve/priv`, the cluster file system, and a join merges that file across nodes. SSH hardening writes
through the link: the keys land in the file it points at, and the link stays, as with a plain file. SSH
hardening sets no in-place fallback; the join, which writes the shared file in `/etc/pve/priv`, writes it in
place (`unsafe_writes: true`). Both shapes are handled, and the run stops if a key does not land.

## Checking the cluster

`cluster-check` checks that `pve-next` and a second node can become one Proxmox VE cluster named `home`, with
the PBS VM as its third vote, and changes nothing on any of them. [`cluster-join`](#joining-the-cluster) runs
the same checks before it writes anything. Both are the captain's: never from an agent session
([AGENTS.md](AGENTS.md)). They log in to both nodes as root with the operator key, so both nodes have been
deployed, to the PBS VM with its password, and read 1Password with `OP_VAULT=home-ops`.

**Host keys, saved first.** Every connection of the check is made under strict host key checking against a key you
verified yourself, never one read from the network during the run. For each of the three machines (`pve-next`,
`pve-node-2` and `pbs`) with no saved key, run `scripts/bin/save-host-key` and compare the key it shows with the
one at the machine's console. It saves the key in that machine's 1Password item, field `ssh-host-key`. While that
field is empty, a run uses [the older copy](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes)
when there is one. With no key at all, or a malformed one, it stops before any login. A machine that was rebuilt
has a new key, so every deploy refuses it until you compare the new key and save it the same way: there is no
certificate authority and nothing to accept on first use. The router's certificate is trusted the same way: save
its SHA-256 fingerprint from the controller's own certificate page in 1Password, item `unifi`, field
`tls-fingerprint`. The reservation commands use only that value, refuse an empty or malformed one, and refuse a
`UNIFI_TLS_FINGERPRINT` that differs from it; a fingerprint read from the network by the tool itself is never a
source.

**Order** (from either Mac, see [What the Mac must have](#joining-the-cluster)):

```bash
# 1. Already done before the first deploy of each node (node setup, step 3); a deploy of a node with
#    PVE_NODE_RESERVATION=confirmed follows only once its reservation was read back. Repeating this
#    changes nothing when both addresses are reserved, and `cluster-check` refuses without them
UNIFI_NODE_ADDRESS=apply OP_VAULT=home-ops yarn nx run unifi:node-address-apply
# 2. Read-only: every refusal below at once, nothing changed
OP_VAULT=home-ops yarn nx run pve:cluster-check --output-style=stream
```

**`cluster-check`** refuses, naming every reason together, unless:

| Check                                                                                                                                        | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| both nodes run a 9.x `pve-manager` (it prints both versions)                                                                                 | a cluster of mixed majors is not supported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| the new node has no `corosync.conf` and no guests, or is already a member of exactly this two-node cluster                                   | the join replaces its `/etc/pve`, once: a member can hold guests. A `corosync.conf` means it is or was in a cluster. The check then reports the membership it found and stops                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `pve-next` is standalone, or already in the cluster of that name                                                                             | a cluster is never created on a node that has a `corosync.conf`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| the two names differ                                                                                                                         | a cluster identifies a node by name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| the clocks agree (within 5 seconds)                                                                                                          | corosync and the certificates need it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| UDP 5405-5412 and TCP 22 and 8006 reach, each way                                                                                            | knet links, root SSH and the API. Both directions and every port must have been probed. A UDP port that is already bound counts only when `ss` shows that corosync holds a socket on the receiver's IPv4 address (or on every IPv4 address; a `[::]` socket is not taken to cover it) and `corosync-cfgtool -n` shows its link from that address to the sender connected on the port that link has in the receiving daemon's own running settings (`corosync-cmapctl runtime.config.totem.interface.`, the `mcastport` it holds for each link number; the `totem.interface.` keys are only the parsed file); it is then listed as not probed. A node whose running corosync does not answer, whose `corosync.conf` places a link on another port than the running daemon does, whose link sits outside 5405-5412, or whose file names no link, is refused, because the check cannot show which port gets the cluster traffic. On a cluster of one node, which has no link yet, a port corosync holds is excused alone and listed as not probed until the join proves it; a port that could not be bound for another reason is refused |
| a task for each node is answered by that node, under the name in 1Password                                                                   | each node has its own ssh connection; the play compares the host name a delegated task returns with the node's own reading, and each node's name with the `hostname` of its 1Password item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| each node is on DHCP, its address is the one in 1Password and the router holds exactly one reservation of it, for the bridge's MAC           | corosync records the address at creation and does not follow a new lease. The reservation is read from the router, read-only, and its MAC must be the bridge's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| the new node has LVM-thin `pve/data`, or `PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed` is set                                                   | the cluster's `local-lvm` is a thin pool; with the setting the join restricts it to `pve-next`, and guests on the new node use its own directory storages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| each node's API certificate, seen from the other node, is the one read over SSH                                                              | each node connects to the other's API from its own place on the network, which does not run through the SSH connection that read the fingerprint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pve-next`'s API presents `pve-next`'s own certificate, and its 1Password root password logs in                                              | the password is sent only to a node that answers to its 1Password name, on a connection whose certificate matches the one read from `pve-next` over SSH and seen from the new node. The new node's certificate is also compared as the controller sees it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| the PBS VM's address is set, and both nodes complete an SSH key exchange with it under the host key saved for it                             | OpenSSH checks the server's signature against the saved key and no credential is offered, so only the machine that owns the key passes; copying the key text another machine advertises does not. Each node's own debug log must show the server's key with the saved key's fingerprint, then OpenSSH matching it, then the client receiving the server's key-exchange completion (`SSH2_MSG_NEWKEYS`) and service acceptance, then the refusal to authenticate, within 30 seconds: OpenSSH logs the match before it verifies the exchange signature, and a refusal alone (a denied connection ends the same way) is not accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| the PBS VM's vote port answers both nodes, `corosync-qnetd` runs there, its account can use `sudo`, and its sshd lets root log in with a key | the join sets the vote up with these, so a PBS VM that is not ready is refused before the cluster is formed. Prepare it with `pbs:deploy-qdevice`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| the cluster has no third vote yet, or both nodes are connected to the PBS VM as its third vote                                               | a vote in any other state is never set up over. The refusal prints what each node reports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| every storage of the new node is one the join can put back: a directory storage of its own, or the same storage `pve-next` has               | the join replaces the new node's `storage.cfg` with the cluster's. On a node with the thin pool, `local` can differ in what it holds; the check then says which settings give way to the cluster's                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

The check is read-only on the nodes: it writes nothing under `/etc/pve` and installs nothing. It probes the UDP
ports with a listener that Ansible runs as an asynchronous job on the receiving node, which leaves one small result
file in root's async directory until the check removes it; the check removes it only after the job's own answer says it ended and did not fail. If a node is lost while the job runs, or answers that
the job is missing or failed, the check names the file or the token to look for, and tells the operator to remove it only once the listener has ended (it ends itself within 15 seconds of its start). The nodes' only connections to the PBS VM are the key
exchange above, which logs in nowhere, and a connection to its vote port. The check itself logs in to the PBS VM
with its password, only after that key exchange passed, and reads there.

## Joining the cluster

`cluster-join` makes `pve-next` and the second node one cluster named `home`, with the PBS VM as the third vote.
It reinstalls nothing, reboots nothing and stops no guest. Run it yourself, never from an agent session
([AGENTS.md](AGENTS.md)).

**What the Mac must have.** Either Mac can run it, with this repository at the merged version and:

- the dependencies installed: run `yarn install --immutable` after cloning, and again after a pull that changes them.
- `sshpass` (`brew install sshpass`), for the PBS VM's password login.
- the operator key in the SSH agent. `ssh-add -L` must list the key saved as `proxmox-ssh-key/public`.
- the 1Password command line tool `op`, signed in.

**Run it.** Deploy both nodes, reserve both addresses and save the host keys first
([Checking the cluster](#checking-the-cluster)). Then run these three, in this order:

```bash
# 1. Prepares the PBS VM to hold the vote. It changes nothing else on that VM
OP_VAULT=home-ops yarn nx run pbs:deploy-qdevice --output-style=stream
# 2. Read-only. Go on only when it says "Every check passed"
OP_VAULT=home-ops yarn nx run pve:cluster-check --output-style=stream
# 3. Forms the cluster
OP_VAULT=home-ops yarn nx run pve:cluster-join --output-style=stream
```

If the new node has no LVM-thin `pve/data`, add `PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed` to the second and
third command. The join ends with "3 of 3 votes, quorate, both nodes connected to the PBS VM".

**What it does.** It writes only what is missing, so a second run on a finished cluster changes nothing:

1. It saves what each node has in `/root/home-ops-cluster-baseline` on that node: the database behind `/etc/pve`,
   the same content as files, and the list of storages. [Going back](#going-back) uses this copy. The copy holds
   the node's private keys, so only root can read it. A node that is in a cluster keeps the copy it has.
2. It installs `corosync-qdevice` on both nodes and, without the thin pool, restricts `local-lvm` to `pve-next`.
3. It runs `pvecm create home` on `pve-next` when that node is in no cluster.
4. It runs `pvecm add` on the new node, with `pve-next`'s certificate fingerprint read over SSH after the create.
   The root password of `pve-next` goes to `pvecm` on its standard input, never on a command line or in a file.
5. It writes each operator key once into the key file both nodes now share.
6. It puts the new node's own directory storages back, for that node only, with every setting they had. Then it
   waits until the new node can use them, `nas-iso` and `pbs-nas`, and checks that the backup key is there.
7. It lets `pve-next`'s root key in to the PBS VM, runs `pvecm qdevice setup` with every SSH connection held to
   the saved host keys, and takes the key away again. The key works from `pve-next`'s address only and for at most
   15 minutes, which the PBS VM's own sshd enforces.
8. It waits until both nodes report 3 of 3 votes.

**If it stops.** Read its last message, then run it again. It finishes what was started, or names what to undo
first.

- After Ctrl-C it stops the play and takes the setup key away, which takes a few seconds. A second Ctrl-C or a
  closed terminal does not stop that part. nx can be back at the prompt before it ends, and can show none of it.
  A command that was running on a node can still finish there, so wait five minutes before the next run.
- To make sure that no setup key is left on the PBS VM, for example after the Mac lost its power, run
  `pbs:deploy-qdevice` again. It removes the key and reads that it is gone.

**After it.**

- `pvecm status` on either node shows `Expected votes: 3` and the flags `Quorate Qdevice`. Any one of the two
  nodes and the PBS VM can be away. With two of them away, running guests keep running, but no guest starts and
  `/etc/pve` is read-only until one is back.
- The new node has the cluster's storages, users, backup job and metric server. Change them on `pve-next`.
- corosync keeps the two addresses it was given, so keep both reservations on the router.
- When you will not go back, remove `/root/home-ops-cluster-baseline` on the new node. Keep the copy on `pve-next`
  for as long as the cluster exists: without it, `cluster-join` refuses to add another node, for example one that
  replaces a new node that is gone for good.

### Going back

These steps take the cluster apart without a reinstall. The new node gets back exactly what it had before the
join. `pve-next` keeps everything it has. Run them as root, at the console or over SSH.

Do not start while a guest is on the new node. Its configuration goes with the cluster, so back up the guest and
remove it, or move it to `pve-next`, first.

1. On `pve-next`, if `pvecm status` shows the flag `Qdevice`, remove the third vote. Both nodes must be running:

   ```bash
   pvecm qdevice remove
   ```

2. On the new node, put back what it had before the join:

   ```bash
   bash -e <<'EOF'
   test -s /root/home-ops-cluster-baseline/config.db
   systemctl stop corosync pve-cluster
   cp /root/home-ops-cluster-baseline/config.db /var/lib/pve-cluster/config.db
   rm -f /var/lib/pve-cluster/config.db-wal /var/lib/pve-cluster/config.db-shm
   rm -rf /etc/corosync/corosync.conf /etc/corosync/authkey /etc/corosync/qdevice /var/lib/corosync/*
   systemctl start pve-cluster
   systemctl restart pvedaemon pveproxy pvestatd
   diff -r --no-dereference --exclude='.*' /root/home-ops-cluster-baseline/etc-pve /etc/pve
   EOF
   ```

   It must end without a message: the last line compares `/etc/pve` with the saved copy.

3. On `pve-next`, take the new node off the cluster, with its name in place of `NAME`:

   ```bash
   new=NAME bash -e <<'EOF'
   # pvecm reads from the mode of this link whether /etc/pve takes writes. /etc/pve/.members says so a second too early.
   until stat -c %A /etc/pve/local | grep -q w; do pvecm expected 1; sleep 1; done
   pvecm delnode "$new"
   rm -rf "/etc/pve/nodes/$new"
   sed -i "/ root@$new\$/d" /etc/pve/priv/authorized_keys
   EOF
   ```

   `pve-next` is now a cluster of one node, and `cluster-join` can add the new node again.

4. Only if `pve-next` must stand alone too, take it out of its own cluster. Its guests keep running:

   ```bash
   bash -e <<'EOF'
   systemctl stop corosync pve-cluster
   pmxcfs -l
   rm -f /etc/pve/corosync.conf
   rm -rf /etc/corosync/corosync.conf /etc/corosync/authkey /etc/corosync/qdevice /var/lib/corosync/*
   pkill -x pmxcfs
   while pgrep -x pmxcfs >/dev/null; do sleep 1; done
   systemctl start pve-cluster
   systemctl restart pvedaemon pveproxy pvestatd
   EOF
   ```

If the join restricted `local-lvm` to `pve-next`, `pvesm set local-lvm --delete nodes` on `pve-next` ends that.

#### The new node was added but never joined

A join that is cut off at the wrong moment leaves the new node in `pve-next`'s list of members while the node
itself still stands alone. The next `cluster-join` names this state and changes nothing. `pve-next` has no quorum
until it is undone, so its `/etc/pve` is read-only, and its running guests keep running. Do step 3 above on
`pve-next`, then run `cluster-join` again.

#### The new node is gone for good

If the new node cannot start any more, `pvecm qdevice remove` refuses, because it needs both nodes. On `pve-next`,
do step 3 first and step 1 after it.

To put another machine in its place at the same address, start on the router: remove the old node's client and its
reservation, because the reservation command refuses while they hold the address. Then set the machine up as in
[Adding another node](#adding-another-node), which saves its new host key before the first deploy, and run
`cluster-join`.

### Cluster and HA

HA stays off. No `ha-manager` resource or group is created and none should be added. The cluster has no
shared storage for guest disks (`local-lvm` is local to each node), so HA could not restart a guest on the other node,
and a node that has HA resources and loses quorum resets itself through its watchdog, rebooting every guest on it.
Without HA, a node that loses quorum keeps its guests running.

**Settings.** `PVE_NODE` (the new node's 1Password item, default `pve-node-2`), `PVE_CLUSTER_NAME` (`home`),
`PVE_CLUSTER_RESTRICT_LOCAL_LVM` (`confirmed` accepts that `local-lvm` stays on `pve-next` only),
`UNIFI_TLS_FINGERPRINT` (optional: only a check against the fingerprint saved in
1Password, which the router read and the reservation command require, see Host keys above) and `UNIFI_PORT` for
the router read. Nothing about the nodes is written in the repository.

## What the automation does

[`src/deploy/index.yml`](src/deploy/index.yml) is one Ansible playbook, wired into
`yarn nx run pve:deploy`. It connects as `root`, with an operator key once root accepts one and
with the root password before that, on the first run; [`scripts/deploy.ts`](scripts/deploy.ts)
reads both from 1Password at run time. Every task
checks current state before changing it and is safe to re-run - see each section for
exactly how. Settings that are not secret and do not change per run are in
[`src/deploy/vars/pve-next.yml`](src/deploy/vars/pve-next.yml).

The order is: version check, repositories, time zone, SSH access, ISO storage, PBS
storage, backup job, GPU, NUT, the network, and SSH hardening last. The GPU step also runs alone, with its
own pre-check and post-reboot verification: see
[7. NVIDIA RTX 5080 GPU passthrough](#7-nvidia-rtx-5080-gpu-passthrough-tasksgpu-passthroughyml).

### 0. Proxmox version check ([`tasks/version.yml`](src/deploy/tasks/version.yml))

Runs first and fails the play unless `pveversion` reports Proxmox VE `9.3` or a later
`9.x` (`pve_minimum_series` in `vars/pve-next.yml`). A host on 8.x, or on a later major
release this automation has not been checked against, is refused. The check compares
the numbers, so `9.10` passes and `9.2` does not.

Nothing is held with `apt-mark`: `pve-manager` and the kernel keep receiving updates
through `apt full-upgrade`.

### 1. Package repositories ([`tasks/repositories.yml`](src/deploy/tasks/repositories.yml))

A fresh Proxmox VE 9 install enables the enterprise repositories, which need a
subscription, so `apt update` returns `401 Unauthorized` and every apt task after it
fails. This task runs before any of them:

- Finds every file in `/etc/apt/sources.list.d` that mentions `enterprise.proxmox.com`.
  In deb822 `.sources` files (`pve-enterprise.sources`, `ceph.sources`) it sets
  `Enabled: no`. A one-line `.list` file has the line commented out.
- Writes `/etc/apt/sources.list.d/proxmox.sources` for `pve-no-subscription` on `trixie`.
  It fails if the host is not on Debian 13.
- Runs `apt update`, which fails the play if a source is still unreachable.

### 2. Time zone ([`tasks/timezone.yml`](src/deploy/tasks/timezone.yml))

Sets `America/New_York` via `timedatectl set-timezone`, only when it isn't already
set - `timedatectl show --property=Timezone --value` is checked first. The backup
job's `21:00` is in this time zone.

### 3. SSH access ([`tasks/ssh.yml`](src/deploy/tasks/ssh.yml))

The root password is used once, to create the account every later run uses:

- Installs `sudo` if it is missing (a fresh install does not always have it).
- Creates the admin user `andrew` (`pve_admin_user` in `vars/pve-next.yml`) with a locked password.
  This is the login name every later run uses (`ssh andrew@<host>`); `deploy` is only the nx target.
- Gives it passwordless sudo through `/etc/sudoers.d/90-andrew`, checked with
  `visudo -cf` before it is installed. Passwordless, because the account has no password
  to ask for.
- Adds each public key from 1Password (`proxmox-ssh-key/public`, one key per line, see
  [`@ha/ssh-public-keys`](../../packages/ssh-public-keys/README.md)) to the user's
  `authorized_keys`, once each, with `lineinfile`. `scripts/deploy.ts` rejects an empty field or a line that is not
  a public key before it connects; the play stops too if a line does not start with `ssh-`, `ecdsa-` or `sk-`.
  Keys already in the file stay.

This task file leaves root alone; root's key and the password logins are handled last, in
[3b. SSH hardening](#3b-ssh-hardening-tasksssh-hardeningyml).

### 3b. SSH hardening ([`tasks/ssh-hardening.yml`](src/deploy/tasks/ssh-hardening.yml))

Runs last in the play (tag `ssh-hardening`). It:

- Adds the same public keys (`proxmox-ssh-key/public`) to `/root/.ssh/authorized_keys` (or the file it links to in `/etc/pve/priv`, see [Adding another node](#adding-another-node)), once each, and
  stops if a line is not a public key or **any** key is not in the file when read back.
- Writes the drop-in `/etc/ssh/sshd_config.d/00-pve-hardening.conf` with
  `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `PubkeyAuthentication yes` and
  `PermitRootLogin prohibit-password`. The file is checked with `sshd -t -f` before it lands, the
  whole configuration is checked with `sshd -t`, and `sshd -T` must show the key-only settings.
- Reloads (not restarts) `ssh`, so open sessions stay up. A re-run changes nothing.

After it, root logs in over SSH with the key. `deploy`, `deploy-gpu` and `verify-gpu` try the key first
and fall back to the password, so they work before and after. It changes SSH only.

### 3c. LXC cgroup keys ([`tasks/lxc-cgroup.yml`](src/deploy/tasks/lxc-cgroup.yml))

Tag `lxc-cgroup`. Proxmox prints `lxc.cgroup.devices.allow is deprecated, this will be a hard error in
the future!` when a container whose config has the cgroup v1 key stops (seen on the old `k8s-main` LXC
20144). The task installs [`files/pve-lxc-cgroup.py`](src/deploy/files/pve-lxc-cgroup.py) and runs it over
`/etc/pve/lxc/*.conf`. In each config, and each snapshot section of it, the script turns the deprecated line into
`lxc.cgroup2.devices.allow` with the same value, or drops it when that section already has that line. Every
other line (`lxc.cap.drop` and the rest) stays as it is. It copies each config it changes to
`/var/backups/pve-lxc-cgroup/<vmid>.conf.<timestamp>` first, edits only files and never starts, stops or
reconfigures a container. A re-run changes nothing. A running container keeps its loaded settings until its
next restart. Under `ansible-playbook --check` the run step is skipped, so a dry run touches no config.

### 4. ISO storage ([`tasks/storage-nas-iso.yml`](src/deploy/tasks/storage-nas-iso.yml))

Registers a CIFS storage `nas-iso` for the TrueNAS SMB share that holds the `isos`
dataset, with content types `iso` (the ISO images Proxmox installs from, under `template/iso`)
and `vztmpl` (container templates, under `template/cache`), mounted at
`/mnt/pve/nas-iso`. The share is write-enabled, so downloads and uploads from Proxmox land on it. The server is `truenas/ip`.

**The share and the account are not defined anywhere in this repo.** `apps/truenas`
does not create the dataset, the share or an SMB user, so their names come from the
`pve-next-iso` 1Password item (`share`, `username`, `password`) - see
[Secrets](#secrets). Set `share` to the name the share has on TrueNAS, which may not be
`isos`.

`pvesm status --storage nas-iso` is checked first; `pvesm add cifs` runs only if it is
absent. If it is already there, `pvesm set` reconciles only the settings Proxmox lets
change (username, password, content); the task reports a change only when the registered
content differs from `nas_iso_content`. The server and share cannot be changed in place,
so the play fails with the `pvesm remove` command to run if they differ. The password is an
argument of one `pvesm` command on the host, and every task that carries it has
`no_log: true`.

**When the add fails.** `no_log` hides the command, so the play reads its exit code and error text
itself, hides the password (raw, shell-quoted and JSON-escaped) and the user name in them, and
stops with the `pvesm` message. Work through the causes in this order:

1. The server does not answer on SMB port 445 from pve-next (firewall, wrong `truenas/ip`).
2. The `share` field is the SMB **share** name on TrueNAS, which is not always the dataset name
   (`isos`).
3. The account is refused or cannot read that share (the `username` field, a TrueNAS user
   without access to the share).
4. The share needs another SMB version: add `--smbversion 3` (or `2.1`) to the add task.
5. The password has characters such as quotes, spaces or `$` that differ between 1Password and
   TrueNAS. The play passes it as one argument, so quoting is not the cause.

The storage keeps the id `nas-iso` and the old host's `iso,vztmpl` content, so the Pi-hole and
Tailscale `provision.tf` files can keep asking for the container template
`nas-iso:vztmpl/...`. Restoring guests from PBS does not need it.

### 5. Proxmox Backup Server storage ([`tasks/storage-pbs.yml`](src/deploy/tasks/storage-pbs.yml))

Registers a PBS storage entry (id `pbs-nas`) against the PBS that runs as a VM on
TrueNAS (`pbs/ip`), datastore `main`, authenticating as the `pbs/backup-username`
account in the PBS realm: `resources/pbs` creates the user as `<name>@pbs`, and the secret
holds the bare name, which stays bare. This task sends `<name>@pbs` to `pvesm` and adds the
realm only when the value has no `@` already. Same check-then-add-or-reconcile idempotency as the ISO storage: an existing
entry is updated with `pvesm set` (username, password, fingerprint), never duplicated.
A different server or datastore fails the play, because those need `pvesm remove` first.

When `pvesm` fails, `no_log` hides the command, so the play reads its exit code and error text,
hides the password and the user id in them, and stops with the `pvesm` message and a list of
causes: the PBS not answering on port 8007, a fingerprint that does not match
`proxmox-backup-manager cert info`, a user that does not exist in the `pbs` realm or has no
access to the datastore, or a password that differs between 1Password and the PBS.

> [!IMPORTANT]
> The **TLS fingerprint** must be in 1Password first - see
> [PBS TLS fingerprint](#pbs-tls-fingerprint).

#### PBS TLS fingerprint

The PBS certificate is self-signed, so Proxmox needs its fingerprint. The playbook reads it
from the `fingerprint` field of the `pbs` 1Password item (`pbs/fingerprint`) and passes it
as `--fingerprint`. The play fails before touching the storage if the storage is being
created and that field is empty.

Get the value on the PBS itself:

```bash
proxmox-backup-manager cert info
```

#### Restoring guests from the old backups

The backups the old host made are encrypted on the client side. The key is a file on the old
host, `/etc/pve/priv/storage/truenas-pbs.enc` (named after the old storage id). Without it the
backups cannot be restored: the PBS holds only ciphertext. On pve-next the storage id is
`pbs-nas`, so the same key must be at `/etc/pve/priv/storage/pbs-nas.enc`.

1. Copy the key from the old host to pve-next, renaming it, before the first restore. It is
   a secret: do not paste it into chat or commit it.
   ```bash
   scp root@<old host>:/etc/pve/priv/storage/truenas-pbs.enc root@<pve-next>:/etc/pve/priv/storage/pbs-nas.enc
   ssh root@<pve-next> 'chmod 600 /etc/pve/priv/storage/pbs-nas.enc && ls -l /etc/pve/priv/storage/'
   ```
2. Restore a guest from the `pbs-nas` storage as usual. Proxmox uses the key when it is there.
3. **Never generate a new key** (`--encryption-key autogen`) for this storage. A new key cannot
   read the old backups.
4. New backups made on pve-next, including the `daily-pbs` job, are then encrypted with the
   same key.
5. **Keep a checked copy of the key in 1Password, before the old host is wiped.** A host that
   loses `/etc/pve/priv/storage/pbs-nas.enc` cannot read its own backups either. The copy is the
   1Password document `pve-next VM backup encryption key` (file `pbs-nas.enc`) in vault `home-ops`.

   **Check the copy** (repeat as needed) from the repository root, on a computer where 1Password
   and the SSH login to pve-next are approved. `pve-next` in the command is the example name of the
   Proxmox host: if it does not resolve, substitute an approved destination that is reachable from
   that computer, keeping `andrew@` and the vault name:

   ```bash
   python3 -I apps/pve/scripts/check-key-copy.py andrew@pve-next home-ops
   ```

   The check reads only the one Document titled `pve-next VM backup encryption key` that holds a
   file named `pbs-nas.enc`, and it downloads that named file itself. Two items with that title stop
   the check, and a titled item that is not such a Document is not read. On pve-next it takes a
   SHA-256 digest of the configured key file's bytes, so the stored fingerprint inside a key file is
   not trusted. It then compares the two digests byte for byte, and the copy must also be a valid
   key whose created and modified dates are both in the form Proxmox writes. It prints the backup
   inventory on its own lines, and an inventory outage does not stop the comparison. It prints
   status words, guest IDs and backup fingerprints, and it changes nothing.

   The check never prints key contents on any path, including a failure: not the key bytes, the
   key's base64 data or its digest, and never the raw text of a failed command. It prints no item ID
   either. Its tests run each exit path with a disposable key and check the output for it.

   Exit 0 means the copy is byte for byte the configured key file. Exit 1 means the copy is not that
   file, or there is no such Document. Exit 3 means pve-next has no configured key file, whatever the
   backups report. Exit 4 means the check stopped, and the `STOPPED` line names the step that failed.

   **Do not wipe the old host** until the check exits 0 and a guest from the old backups has been
   restored on pve-next.

The playbook never touches this file: nothing in `apps/pve` creates, copies, replaces or
deletes it, and the storage is added without `--encryption-key`. The key is not read from
1Password by the playbook or any task; only the check above reads it.

### 6. Backup job ([`tasks/backup-job.yml`](src/deploy/tasks/backup-job.yml))

Creates the daily backup to PBS of the guests the job selects, and the notification that mails
failures. All of it is cluster-wide state kept with `pvesh`, checked first and changed
only when it differs, so a second run changes nothing.

| Object  | Id                     | Setting                                                                                                                 |
| ------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Job     | `daily-pbs`            | schedule `21:00` daily, selection mode all guests less the excluded guests, mode `snapshot`, enabled, storage `pbs-nas` |
| Target  | `backup-failures-mail` | a `sendmail` target that mails the address in `pve-next/notify-email`                                                   |
| Matcher | `backup-failures`      | field `type` is `vzdump` and severity is `error`, sent to `backup-failures-mail`                                        |

The job on the host changes at the next `deploy` of pve-next.

The job uses the Proxmox notification system (`notification-mode notification-system`),
so the matcher decides who hears about it.

<!-- prettier-ignore-start -->
> [!IMPORTANT]
> **Give the mail target a relay.** A `sendmail` target hands the message to the host's own
> postfix, and this repo holds no relay settings. Set them by hand on pve-next, then test:
>
> - In `/etc/postfix/main.cf`: `relayhost = [<relay host>]:<port>`, and when the relay
>   needs a login, the SASL settings (`smtp_sasl_auth_enable`, `smtp_sasl_password_maps`,
>   `smtp_tls_security_level`) and an allowed sender address.
> - Or replace the target with an SMTP one (`pvesh create
/cluster/notifications/endpoints/smtp`) with the relay's server, port, mode,
>   username, password and from-address, and point the matcher's `--target` at it.
> - Test with `pvesh create /cluster/notifications/targets/backup-failures-mail/test`.
<!-- prettier-ignore-end -->

The play disables Proxmox's built-in `default-matcher`, which mails every notification
to root through the `mail-to-root` target. The `mail-to-root` target itself stays. Add a matcher for
any other notification you want mailed.

Left alone on purpose: the retention of the backups. Retention is set where the snapshots live, in the prune
job of the PBS datastore (see [`resources/pbs`](../../resources/pbs/README.md)).

### 7. NVIDIA RTX 5080 GPU passthrough ([`tasks/gpu-passthrough.yml`](src/deploy/tasks/gpu-passthrough.yml))

Makes the RTX 5080 ready to pass through to a VM (the [`windows-dev`](../../resources/windows-dev/README.md)
VM) and keeps the host off it. It adds **no** `hostpci` line to any VM and creates no PCI
resource mapping: [`windows-dev`](../../resources/windows-dev/README.md) does both, and refuses
to go on until the card is bound to `vfio-pci` in an IOMMU group of its own.

#### Running the GPU preparation

The GPU step has its own playbook and two nx targets, so it runs without the network,
storage and backup steps of `deploy`. Neither is run from an agent session
([AGENTS.md](AGENTS.md)).

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault,
run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```bash
OP_VAULT=home-ops yarn nx run pve:deploy-gpu  # pre-check, then change only what differs; never reboots
# reboot pve-next from the console when it says REBOOT REQUIRED
OP_VAULT=home-ops yarn nx run pve:verify-gpu  # after the reboot: PASS or FAIL per check, read-only
```

Both log in as `root` like `deploy`, with the password from 1Password while no operator key
logs in to root, so they work before the admin user exists. `yarn nx run pve:deploy` still runs
the same tasks (tag `gpu`), so
`ansible-playbook --tags gpu` against `src/deploy/index.yml` is the same step.
`deploy-gpu` is safe to re-run: on a host that is already correct and rebooted it changes
nothing and says "No reboot needed".

The play works in three phases:

1. **Pre-check (read-only).** Before anything is written it prints the running kernel and
   its command line, how many IOMMU groups the running kernel has, for each NVIDIA function
   its driver, `reset_method` and IOMMU group (with the other members of that group), the
   boot loader (GRUB or systemd-boot) and the PCI ids it will bind. It **stops, having
   changed nothing,** when there is no NVIDIA device, or when the card shares an IOMMU group
   with anything other than its own functions and PCI bridges. With the IOMMU off there are
   no groups to judge, so it carries on and leaves that check to the verification.
2. **Changes.** Each is made only when the file differs, so a correct host is left alone:

   - **IOMMU.** Uses the IOMMU group count of the running kernel from the pre-check. Proxmox VE kernels turn the
     IOMMU on by default for AMD and, from kernel 6.8, for Intel, so when there are groups
     nothing is added. When there are none it adds `intel_iommu=on` or `amd_iommu=on`,
     picked from the CPU vendor.
   - **Kernel command line.** Adds `vfio-pci.disable_idle_d3=1`, which stops the card going
     into the D3 power state that Blackwell cards are reported not to leave again.
     `iommu=pt` is deliberately **not** added: reports of RTX 50 cards failing to start with
     `1:1 IOMMU mapping` tie it to the failure. An `iommu=pt` already on the line is left alone.
   - **GRUB or systemd-boot.** A host whose `/etc/kernel/cmdline` exists and that
     `proxmox-boot-tool status` reports as configured with `uefi` is a systemd-boot host: the
     words are appended to that one line and `proxmox-boot-tool refresh` runs. Any other host
     is edited in `/etc/default/grub`. Existing parameters are kept and re-running changes
     nothing. Editing that input file is not enough, because the host boots from the
     _generated_ config, so the play then reads `/boot/grub/grub.cfg` (GRUB) or the
     `proxmox-boot-tool` loader entries (systemd-boot, read from the ESPs listed in
     `/etc/kernel/proxmox-boot-uuids`) and runs `update-grub` or `proxmox-boot-tool refresh`
     whenever that config lacks a wanted parameter - even when the input file was already
     right, for example after an earlier run that edited it and was interrupted. When the
     generated config already has the parameters nothing runs. After `update-grub` the play
     reads `grub.cfg` back and fails if the parameter is still missing from a Linux kernel entry
     (recovery and memtest86+ entries are ignored).
   - **Modules.** Loads `vfio`, `vfio_iommu_type1` and `vfio_pci` at boot
     (`/etc/modules-load.d/vfio.conf`; `vfio_virqfd` no longer exists).
   - **Host drivers off.** Blacklists `nouveau`, `nova_core`, `nvidiafb`, `nvidia` and
     `nvidia_drm` in `/etc/modprobe.d/blacklist-nvidia-host.conf`.
   - **The binding.** Reads the NVIDIA vendor:device ids from `lspci -nn -d 10de:` **at run
     time** - nothing is hardcoded, so the same task binds whatever card is installed - and
     writes `options vfio-pci ids=<the card and its audio function> disable_idle_d3=1`, plus
     `softdep` lines so `vfio-pci` loads before `nouveau`, `nova_core`, `nvidiafb` and
     `snd_hda_intel`, to `/etc/modprobe.d/vfio-pci-nvidia.conf`. The play fails if there is no
     NVIDIA device.
   - Rebuilds the initramfs only when a modprobe or module file changed.

3. **Report.** It says what changed and whether the host needs a reboot. A reboot is
   required when anything changed, **or** when the running kernel does not yet have the
   binding (the IOMMU on, `vfio-pci.disable_idle_d3=1` on the command line and every
   NVIDIA function on `vfio-pci`), even if the files were already right. The play never
   reboots the host and has no option to. A reboot takes down every guest on pve-next:
   k8s-main (so the whole cluster and monitoring), Pi-hole 1 and Tailscale, so pick a quiet
   time and do it from the console.

The `softdep` lines and the exact blacklist set are common practice, not something
Proxmox documents, and the whole task
has real-host records but no all-pass recap: the Dec 7 `deploy` ran its VFIO stage, a Dec 11
run failed GRUB validation, the journal shows a later Ansible `update-grub`, and the Dec 11
windows-dev VM build confirmed `vfio-pci` binding and IOMMU isolation - see
[Status](#status-what-has-run).

#### Verify after the reboot

`OP_VAULT=home-ops yarn nx run pve:verify-gpu` runs [`gpu-verify.yml`](src/deploy/gpu-verify.yml),
which changes nothing, prints the running state and one `PASS` or `FAIL` line per check,
and fails when any check fails. It checks that:

- an NVIDIA device is installed and the IOMMU is on (the running kernel has groups);
- the kernel command line has `vfio-pci.disable_idle_d3=1` and no `iommu=pt`;
- every NVIDIA function is bound to `vfio-pci` and in an IOMMU group;
- the card shares its group with nothing but its own functions and bridges;
- the graphics function offers a `reset_method` (reports describe `flr bus` for Blackwell).

The same by hand, on the host:

```bash
cat /proc/cmdline                                     # vfio-pci.disable_idle_d3=1, no iommu=pt
BDF=$(lspci -D -d 10de: | awk 'NR==1{print $1}')
lspci -nnk -s "${BDF%.*}"                             # both functions: Kernel driver in use: vfio-pci
cat /sys/bus/pci/devices/$BDF/reset_method            # reports describe "flr bus" for Blackwell
dmesg | grep -i -E 'DMAR|IOMMU|AMD-Vi|1:1|FLR'
for g in /sys/kernel/iommu_groups/*/devices/*; do
  echo "$(basename "$(dirname "$(dirname "$g")")"): $(lspci -nns "$(basename "$g")")"
done | grep -i nvidia
```

If the kernel command line check fails after a reboot, the generated boot config did not
carry the parameter. Run `OP_VAULT=home-ops yarn nx run pve:deploy-gpu` (it regenerates the
boot config), or by hand on a GRUB host `update-grub` and confirm
`grep -c disable_idle_d3 /boot/grub/grub.cfg` is not 0. Either way **reboot afterwards**:
the parameter only reaches `/proc/cmdline` on the next boot.

If the card shares a group with other devices, try another PCIe slot. This is a
motherboard/PCIe topology property this playbook cannot fix; the ACS-override kernel
workaround (`pcie_acs_override=downstream,multifunction`) is a correctness override, not a
fix, and only worth reaching for after trying another slot.

#### If a VM will not start with the card

Blackwell passthrough on Proxmox VE 9 has open upstream reports. Try them in this order,
rebooting between steps:

1. `error getting device from group N: No such device` ([Proxmox bug
   7374](https://bugzilla.proxmox.com/show_bug.cgi?id=7374)): turn off "Kernel DMA
   Protection" and "Pre-boot DMA Protection" in the BIOS (the kernel log line is `Firmware
has requested this device have a 1:1 IOMMU mapping`), then try another kernel
   (`apt install proxmox-kernel-6.17`, then `proxmox-boot-tool kernel pin <version>`).
2. `not ready ... after FLR; giving up`: the reset never completed. Power the host off
   completely, not a reboot, before the next try.

Inside the VM, use the NVIDIA **open** kernel modules (driver branch 570 or later); the
closed modules cannot drive a Blackwell card.

### 8. NUT UPS monitoring ([`tasks/nut-client.yml`](src/deploy/tasks/nut-client.yml))

<!-- prettier-ignore-start -->
> [!WARNING]
> **A misconfigured client here can shut this host down unexpectedly.** Check the NUT server
> address, UPS name and thresholds below against the NUT server before you merge a change to them:
> run `upsc -l <server>` and `upsc ups@<server>` from pve-next.
<!-- prettier-ignore-end -->

Installs `nut-client` (client-only - no local `upsd`) and configures `upsmon` to
monitor the TrueNAS box's NUT server (its UPS service, provisioned by
[`apps/truenas`](../truenas/README.md)) as a NUT server at the TrueNAS address (`truenas/ip` in 1Password), `secondary`
mode, and to run `shutdown -h +0` on `FSD` (forced shutdown, signalled by the NUT server) or
on its own low-battery detection.

- `/etc/nut/nut.conf` is set to `MODE=netclient` - this host never runs `upsd`, it
  only monitors.
- `/etc/nut/upsmon.conf` is templated from
  [`templates/upsmon.conf.j2`](src/deploy/templates/upsmon.conf.j2) with a `MONITOR`
  line carrying the NAS host, UPS name, and the shared monitor credentials (see
  [Secrets](#secrets)). Rendered with `no_log: true` since it embeds a password.
- The `nut-monitor` (`upsmon`) service is enabled and started, restarted only when
  the rendered config actually changed.
- The UPS name `ups` is the TrueNAS default. It must match the one the TrueNAS UPS service uses, see
  [NUT monitor account](#nut-monitor-account-and-ups-name).

#### NUT monitor account and UPS name

The TrueNAS UPS service authenticates NUT clients with a
username/password pair configured on the TrueNAS box by [`apps/truenas`](../truenas/README.md),
plus a UPS name that identifies the device to `upsmon`'s `MONITOR` line. Both must match the
TrueNAS UPS service settings, so populate `nut/monitor-username` /
`nut/monitor-password` in 1Password to match - see
[Secrets](#secrets). The TrueNAS NUT server's permitted
clients are set there too, as in [gaming-pc's equivalent step](../gaming-pc/README.md#nut-ups-monitoring).

### 9. Network ([`tasks/network.yml`](src/deploy/tasks/network.yml))

<!-- prettier-ignore-start -->
> [!WARNING]
> **This step can lock out SSH access to `pve-next` and everything it hosts.** Read
> [Network rollback](#network-rollback-if-this-goes-wrong) before running it.
<!-- prettier-ignore-end -->

The address is **never set here**: the host takes it from DHCP, and the bridge stays on
DHCP, also on a node installed with a fixed address: the first reload moves it to DHCP, so
its router reservation must be in place before the first `deploy`, see [Adding another node](#adding-another-node). The task sets the DNS servers to `1.1.1.1` and `8.8.8.8` (search domain
`smith-simms.family`) and makes the node name resolve to the DHCP address.

- The primary bridge is **detected, not assumed**: the playbook reads
  `ansible_default_ipv4.interface` (the interface currently holding the default
  route) and fails closed if it doesn't look like a Proxmox bridge (`vmbr*`).
- The bridge's existing `bridge-ports` (the physical NIC(s) it's attached to) is read
  out of the current `/etc/network/interfaces` and preserved in the new config, so the
  physical NIC binding is never guessed. Other bridge options the installer wrote (for
  example `bridge-vlan-aware`) are not carried over; add them to
  [`templates/interfaces.j2`](src/deploy/templates/interfaces.j2) if this host needs them.
- `/etc/network/interfaces` is backed up to `/etc/network/interfaces.pre-pve-automation.bak`
  **once**, before the first change - re-running never overwrites that backup. The file
  from just before each run is kept as `interfaces.previous-run`.
- The new file is templated, then checked with `ifreload --all --syntax-check`
  ([`tasks/interfaces-syntax-check.yml`](src/deploy/tasks/interfaces-syntax-check.yml)).
  ifupdown2 exits 1 for a warning as well as an error, and the stock Proxmox installer file
  carries `bridge-fd 0`, which it warns about (`warning: vmbr0: bridge-fd: value of out range
"0": valid attribute range: 2-255`). So a nonzero exit counts as passed only when every
  non-empty line of stderr starts with `warning:` and stdout has no error text; the warning is
  printed and the play goes on. Any other output, or a nonzero exit with no output, fails the
  check: the previous file is put back and the play stops before anything is reloaded. (The
  old `ifup --syntax-check` validation passed a temporary file where `ifupdown2` expects an
  interface name.)
- The template keeps `bridge-fd 0`, as the installer writes it. With `bridge-stp off` the
  forward delay should not matter, but that was not confirmed on this host, so the line stays
  and the warning is tolerated. Drop it from
  [`templates/interfaces.j2`](src/deploy/templates/interfaces.j2) once a host shows the bridge
  behaves the same without it.
- Applied with `ifreload --all`, not a reboot, and only when the templated file changed. The play
  then waits for SSH to answer again ([`tasks/wait-for-ssh.yml`](src/deploy/tasks/wait-for-ssh.yml)),
  probing the address the play connected to (`pve-next/host`, or its `ansible_host`). The wait runs
  on your machine, so the host is named explicitly; `ansible_host` inside a task delegated to
  localhost is localhost's own. The address is not guessed: if DHCP gave the host a new one, the
  play stops after 60 seconds saying so. The reload is already applied then. Find the address
  with `ip -br addr show vmbr0` on the console, put it in the `host` field of the item of the selected node
  (`pve-next/host`, or `pve-node-2/host` with `PVE_NODE=pve-node-2`), and run `deploy` again.
  A DHCP reservation on the router avoids it.
- **`/etc/hosts` and `/etc/resolv.conf`** are written by
  [`files/pve-host-network.py`](src/deploy/files/pve-host-network.py), installed in
  `/usr/local/lib/pve-host-network/`. It reads the bridge's current address, points the
  node name at it in `/etc/hosts` (Proxmox needs the host name to resolve to the host's own
  address), writes the two DNS servers to `/etc/resolv.conf`, and, when the address in
  `/etc/hosts` changed, runs `pvecm updatecerts --force` and restarts `pveproxy` and
  `pvedaemon` so the web certificate matches. The bridge's `post-up` line runs it on
  every boot and every `ifreload`, so the entry follows a new lease; the task runs it
  once itself. It prints `changed` or `unchanged`.
- When `/etc/dhcp/dhclient.conf` exists, the task adds `supersede domain-name-servers
1.1.1.1, 8.8.8.8;`, so a lease renewal does not put the DHCP server's DNS back.

The Dec 7 run reached `ifreload` and the DHCP and DNS refresh helper on the real host. No
record shows the result after a changed DHCP lease or on a rerun of the network task, so
whether PVE 9 uses `dhclient` for `inet dhcp`, how `ifupdown2` orders `post-up` against the
lease, and the certificate refresh are unconfirmed. A lease that
changes the address while the host is up is not noticed until the next `ifreload` or
boot, so give the host a DHCP reservation.

#### Network rollback (if this goes wrong)

If `ifreload` applies a bad config and SSH drops:

1. **Console of the node you are running it against.** With `PVE_NODE` unset, or with
   `PVE_NODE=pve-next`, that node is pve-next, which has an ASUS IPMI Expansion Card (a BMC): before
   running this playbook again, check that its remote console works, not just that its web page
   signs in. With `PVE_NODE` set to another node, use that node's own console (its BMC, if it has
   one, or its keyboard and monitor or a KVM), never pve-next's BMC. If the console does not work, assume physical console access is the only
   fallback.
2. At the console, log in as root and restore the backup:
   ```bash
   cp /etc/network/interfaces.pre-pve-automation.bak /etc/network/interfaces
   ifreload -a
   ```
3. If `ifreload` itself is unresponsive, a reboot will pick up the restored
   `/etc/network/interfaces` on the next boot.
4. Confirm SSH access is back (`ip -br addr show vmbr0` on the console gives the address
   to try) before re-attempting the playbook.

### 10. Observability ([`tasks/observability.yml`](src/deploy/tasks/observability.yml), [`tasks/logs.yml`](src/deploy/tasks/logs.yml))

Sends a Proxmox host's logs and metrics to the cluster, so nothing is typed into the Proxmox UI.
`yarn nx run pve:deploy` does **not** run these for pve-next: they need the Kubernetes node
(`k8s/ip`), which is not there until k8s-main is restored, and the log check fails the play
while it is missing. Run `yarn nx run pve:deploy-observability` after k8s-main is up. It targets
pve-next (`pve-next/host`) and logs in as the admin user `andrew` (`pve_admin_user` in
[`vars/pve-next.yml`](src/deploy/vars/pve-next.yml)), which the `deploy` target creates, with the
operator's SSH key and sudo. The metric server step alone is
[`deploy-metrics`](#11-metrics-metricsyml).
The destination is the Kubernetes node (`k8s/ip`) on the NodePorts the `logs` and `metrics`
deployments publish. The log half is [`tasks/logs.yml`](src/deploy/tasks/logs.yml), which the
[guests](#proxmox-guests) run too, so the host and every guest send the same stream.

- Installs `rsyslog` (Proxmox VE logs to journald only until rsyslog is installed) and templates
  `/etc/rsyslog.d/90-victorialogs.conf`, which forwards everything to VictoriaLogs over TCP in
  RFC 5424 format (port `30514`) with a 100MB disk queue. The file is installed at its real path
  and then `rsyslogd -N1` checks the whole configuration (`/etc/rsyslog.conf` plus
  `/etc/rsyslog.d`). A config that fails is rolled back (the previous file is restored, or the new
  one removed) and the play fails before rsyslog restarts. The `restart rsyslog` handler runs only
  when the config changed. Ansible's `validate:` option is not used because `rsyslogd` gets
  "Permission denied" reading a file from Ansible's temporary directory.
- Adds a `victoriametrics` InfluxDB metric server with `pvesh create`.
  If it already exists, it compares server, port, protocol, organization, bucket and the disabled
  flag, and runs `pvesh set` only on drift.
- Checks that logs really leave the host. After the rsyslog restart it logs a
  `forwarding check` message with `logger` and requires an established TCP connection to
  the VictoriaLogs port, retrying for 30 seconds, so a host that forwards nothing fails
  the play instead of looking configured. Find the message in VictoriaLogs with
  `hostname:"<hostname of pve>" "forwarding check"`. The kernel log comes from rsyslog's
  `imklog` module, which the host keeps (only the LXC guests drop it).
- Reports the health of the NVMe drives, see [NVMe health](#nvme-health-tasksnvme-healthyml), and trims the host and its containers weekly, see [Weekly TRIM](#weekly-trim-taskstrimyml).
- Does not touch the network, GRUB or any guest, so it is safe to run on its own:
  `--tags observability`, or the `deploy-observability` target below.

[`src/deploy/observability.yml`](src/deploy/observability.yml) runs only these tasks, and
`yarn nx run pve:deploy-observability` runs it against pve-next. It no longer reads `proxmox/ip` or
`proxmox2/ip`: the old host is not configured by this app any more. The ports are in
[`vars/pve-next.yml`](src/deploy/vars/pve-next.yml). Logs, NVMe series and trim series carry
the node's host name, here `pve-next`; the old host reported as `pve`. The Logs dashboard lists both
names.

Metric servers are cluster-wide (`/cluster/metrics/server`), so the playbook detects cluster
membership on every host: a host is clustered when `/etc/pve/corosync.conf` exists, and its
cluster name is the `cluster_name:` line in that file. Hosts that share a cluster name share one
metric server entry, and only the first of them in play order lists, creates and reconciles it.
A standalone host (no `corosync.conf`) manages its own entry. rsyslog is configured on every host
either way.

#### NVMe health ([`tasks/nvme-health.yml`](src/deploy/tasks/nvme-health.yml))

Every guest on this host, the Kubernetes node included, runs on the host's NVMe drive. When
that drive stalls writes for minutes (as it did in November 2026), etcd on the Kubernetes
node stalls with it. node-exporter in the guest sees the drive's latency but cannot read its
SMART log, and the Proxmox metric stream does not carry SMART data. So the host reports it:

- Installs `nvme-cli` and [`files/nvme-health.py`](src/deploy/files/nvme-health.py), run every
  5 minutes by the `nvme-health.timer` systemd timer. The script (python3 standard library only)
  runs `nvme smart-log` for each controller in `/sys/class/nvme` and sends the result to
  VictoriaMetrics, at the same address as the metric server.
  `python3 /usr/local/lib/nvme-health/nvme-health.py print` shows what it would send.
- Series, labelled `host`, `device` (`nvme0`), `model` and `serial`: `nvme_smart_critical_warning`,
  `nvme_smart_percentage_used`, `nvme_smart_available_spare_percent`,
  `nvme_smart_available_spare_threshold_percent`, `nvme_smart_media_errors`,
  `nvme_smart_error_log_entries`, `nvme_smart_temperature_celsius`, `nvme_smart_unsafe_shutdowns`,
  `nvme_smart_power_on_hours`, `nvme_capacity_bytes`, `nvme_smart_data_units_written`/`_read` and the two temperature
  time counters. `nvme_health_collect_ok` is 0 for a drive whose SMART log cannot be read, and
  `nvme_health_push_timestamp_seconds` is the heartbeat. nvme-cli can print its 128-bit counters (media errors, power on hours, data units, unsafe shutdowns) as strings of digits, which the script reads as numbers; a field it cannot read is named on stderr (`journalctl -u nvme-health`) and left out.
- The rules are the `pve` VMRule in
  [`deployments/production/alerting/pve-vmrules.yaml`](../../deployments/production/alerting/pve-vmrules.yaml):
  `PVENVMeCriticalWarning`, `PVENVMeMediaErrors` (new errors in the last day) and `PVENVMeWearCritical`
  (over 95% of rated endurance) are critical; `PVENVMeWearHigh` (over 80%), `PVENVMeSpareLow`,
  `PVENVMeHealthSourceFailing` and `PVENVMeHealthMetricsMissing` (a node's timer has not pushed for
  25 minutes) are warnings. Each node pushes its heartbeat under its own `host` label, and
  `PVENVMeHealthMetricsMissing` fires for each node apart, so one silent node raises it while the
  other keeps pushing: `pve-next` by name in that VMRule, and any other node by the rule of the same
  name in [`pve-expected-nodes`](../../deployments/production/pve-expected-nodes), from the private
  name in its sealed secret, also when that node never pushed.
  They exclude `job="gaming-pc"`: the gaming PC reports the same `nvme_smart_*` series
  ([`apps/gaming-pc`](../gaming-pc/README.md#drive-health)) and has rules of its own.
  They are unit-tested by `yarn nx run pve:test`.

#### Weekly TRIM ([`tasks/trim.yml`](src/deploy/tasks/trim.yml))

The containers (cluster node, Pi-holes, subnet router) live on the LVM-thin pool `pve/data`, which sits on the host's single NVMe drive. Nothing told that drive which blocks the guests had freed, so it kept garbage-collecting stale data and stalled writes. This task makes the trim part of the deploy:

- Enables the distro `fstrim.timer`, which trims the host's own file systems.
- Installs [`files/pve-trim.sh`](src/deploy/files/pve-trim.sh) (to `/usr/local/lib/pve-trim/`), the `pve-trim.service` unit and the `pve-trim.timer` timer. The timer runs every Sunday at 03:30 with a random delay of up to 30 minutes and `Persistent=true`, so a host that was off then trims at the next boot. The script runs `pct fstrim` for every running container, skips stopped ones, goes on after a container that fails, and runs at idle I/O priority. `pve-trim.sh print` trims and shows the metrics instead of pushing them.
- Checks `lvs -o discards pve/data` and fails the play with the fix (`lvchange --discards passdown pve/data`) unless it says `passdown`: with `nopassdown` or `ignore`, a trim of the containers frees blocks in the pool but never reaches the drive. A pool that does not exist is reported and skipped; set `pve_trim_thin_pool` in the play vars for a pool with another name.
- Pushes `pve_trim_containers_trimmed`, `pve_trim_containers_failed` and `pve_trim_last_run_timestamp_seconds` after each run, plus `pve_trim_last_success_timestamp_seconds` only when every container was trimmed, to the same VictoriaMetrics endpoint as the NVMe health series. `PVETrimStale` (warning) fires for a host that sent its NVMe health heartbeat 10 days ago and has had no clean run for 10 days, also one that never had a clean run. It is unit-tested by `yarn nx run pve:test`.

The deploy does not run a trim itself, so the first one is the next Sunday slot. To trim now, run `systemctl start pve-trim.service` on the host, which can take minutes and loads the drive. Check the schedule with `systemctl list-timers fstrim.timer pve-trim.timer`.

### 11. Metrics ([`metrics.yml`](src/deploy/metrics.yml))

A separate playbook, `yarn nx run pve:deploy-metrics`, points the Proxmox metric server
at the configured metrics service. The entry is the cluster's: `pve-next` manages it, and a node selected with `PVE_NODE` only while it is on its own (no `corosync.conf`), so a joined node never takes it over. It is separate from `deploy` because k8s-main
is restored onto pve-next after the host is set up, so VictoriaMetrics is not there yet
when `deploy` runs.

- It reuses [`tasks/metrics-server.yml`](src/deploy/tasks/metrics-server.yml), the same
  tasks the [observability](#10-observability-tasksobservabilityyml-taskslogsyml) bundle runs: an
  InfluxDB metric server `victoriametrics`, reconciled only on drift. The tasks were moved out of
  `observability.yml` unchanged.
- Before it saves anything it checks from the selected node that the service answers, so it
  stops with a clear message while k8s-main is not up, instead of saving a metric server
  that sends nothing.
- It connects as the admin user `andrew` (`pve_admin_user`), which the `deploy` target creates, with the operator's SSH key and sudo,
  so it handles no secret. Run `deploy` first.
- The ports, server id, organization and bucket are in
  [`vars/pve-next.yml`](src/deploy/vars/pve-next.yml).

#### Dashboard and host alerts

The `Proxmox VE host` dashboard in Grafana (`deployments/base/grafana/dashboards/pve.json`, uid `pve-host`) shows the hosts with no agent installed on them. Its Node variable lists the nodes by the `host` label of the metric stream and shows all of them by default, so a node that starts reporting appears with no change here. The sensor and drive speed panels read node_exporter in two containers, which see the host those containers run on (pve-next today), so they do not follow the picked node and say so in their titles. Nothing new is installed for it: it reads three sources that already reach VictoriaMetrics, two of them set up by this app:

- **The Proxmox metric stream** (this section) carries the host (`object="nodes"`: CPU, load, memory, swap, network ports), each guest (`object="qemu"` or `"lxc"`: CPU, memory, network, disk I/O, uptime) and each storage (`object="storages"`: used, total, active). Per-guest disk use is not reported for virtual machines. A stopped guest stays in the stream with an uptime of 0, so the panels count a guest as running only while its uptime is above 0.
- **node_exporter in the tailscale and pihole-1 containers** reads the host's own sensors and its NVMe drive, because a container sees the host's `/sys`. The dashboard and the alerts join those series on `instance` with `node_uname_info{release=~".+-pve"}` (the host kernel) and take `max`, so either container is enough, and Pi-hole 2 (on the NAS) is left out. If both stop, only the temperature and drive speed panels go empty. The mainboard's `T_Sensor` reads a constant -62 C and the case fan 0, so the dashboard leaves them out.
- **The NVMe health and trim timers** ([NVMe health](#nvme-health-tasksnvme-healthyml), [Weekly TRIM](#weekly-trim-taskstrimyml)) carry drive wear, spare capacity, errors and temperature.

Rows: Overview (CPU, memory, `local-lvm` use, CPU temperature, drive write time, guests running, memory over time), Host, Guests, Storage, Drive and sensors, and Is the data arriving (the age of each source). Every panel follows the Node picker except the ones titled `(not per node)`: CPU temperature, drive speed and the sensor sources come from node_exporter in the tailscale and pihole-1 containers, which read the host they run on (pve-next today), so those panels follow the containers, not the picked node. The Guests table has a Node column. NVMe timer age shows each picked node apart: its time since its last heartbeat for 7 days, then `none` in red, also for a picked node that never pushed, so a node whose timer stopped stays on it while another keeps pushing. Host metrics age also shows each picked node apart: its time since its last host reading, for as long as the Node picker lists it. It shows `none` in red when VictoriaMetrics finds no reading of the node in the range or in the 24 hours before it, only later ones. A range that ends now can show that for about 30 seconds after a node starts to report, because VictoriaMetrics reads 30 seconds behind the clock (its default `-search.latencyOffset`). A past range shows it for a node that only reported after the range, on the last UTC day the Node picker looks at. For that, both queries look one day and one minute past the range: Grafana rounds the end of the Node picker's range up to the next minute, and VictoriaMetrics lists the hosts of whole UTC days. CPU usage, Memory used, Guest disk, `local-lvm` used and Trim age show the last value of each picked node. The first four drop a node 5 minutes after its last reading, and Trim age 30 days after its last clean trim, so look for a silent node on Host metrics age. All seven are tables with one row per node, sorted by name, because the text of a stat panel shrinks as nodes are added: with eight nodes the names are about 6 px high. The text of a table keeps its size for any number of nodes, and the table scrolls when its rows do not fit the tile. A long name wraps at its hyphens. A part with no hyphen that is wider than the column is cut off, and the eye icon that appears when you point at the name opens the full name. In NVMe timer age and Host metrics age, one query returns both the ages and `none`, because a table shows the values of each query in a column of their own. Each query keeps only the label that names the node, because a table also shows every label in a column of its own. Trim age is always in days with one decimal. NVMe timer age, Host metrics age and Trim age each take a third of their row, with the count tiles in a row below, because in a 1280 px window with the Grafana menu docked a tile half as wide cuts an age such as 2.44 weeks and wraps an ordinary name such as `pve-node-2`. They are seven grid units high, so four nodes still fit without a scroll when a long name wraps onto three lines. The test in [`apps/grafana`](../grafana) runs the queries of both age panels in VictoriaMetrics over the states of its fixture, including a node the Node picker lists only by readings on the day the range starts or ends, or on the day after when that end rounds up to midnight: `yarn nx test grafana` (needs Docker). It reads both panels for three nodes at the dashboard's default range, and Host metrics age also for two nodes at ranges of 1 hour and 7 days. It runs the queries of the other five tables for every choice of one to eight nodes: each picked node with a reading in the tile's window has one row with its own value, and no other node shows.

The `pve-host` rule group in [`pve-vmrules.yaml`](../../deployments/production/alerting/pve-vmrules.yaml) covers five host problems with six rules, and `PVEExpectedNodeMetricsMissing` (a separate rule in [`pve-expected-nodes`](../../deployments/production/pve-expected-nodes)) names the other nodes that must report. All are warnings except `PVELocalLVMCritical`:

| Alert                                    | Fires when                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PVEHostMetricsMissing`                  | pve-next sent no host metrics from the metric stream for 10 minutes, also if it never reported. Other nodes are covered by `PVEExpectedNodeMetricsMissing`, so one outage raises one alert                                                                                                                                                                                                                                                                           |
| `PVEExpectedNodeMetricsMissing`          | a node named in the sealed secret `pve-expected-nodes` (field `PVE_EXPECTED_NODE_2`, filled from the `hostname` of its item) sent no host metrics for 10 minutes, also if it never did. Without the secret the rule names `pve-next`, which it leaves to the rule above, so it stays quiet. Retiring a node means taking its name out of that field, which stops its alert. A further node needs a field, a line in each rule of the file and its entry in apps.yaml |
| `PVEMemoryHigh`                          | memory over 97% used for 30 minutes on a host (under 4 GiB available of 123.5 GiB on `pve-next`, which sits near 95% for days without harm). It reports low available memory, not a guest about to be killed                                                                                                                                                                                                                                                         |
| `PVELocalLVMHigh`, `PVELocalLVMCritical` | `local-lvm` of a node over 80% (warning) or 90% (critical) for 30 minutes. The warning keeps firing while the critical alert is pending, and Alertmanager hides it once the critical one fires                                                                                                                                                                                                                                                                       |
| `PVECPUTemperatureHigh`                  | CPU Tctl (`k10temp` `temp1`) over 90 C for 15 minutes                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PVEDriveWriteSlow`                      | `nvme0n1` takes over 100 ms on average per write for 2 minutes                                                                                                                                                                                                                                                                                                                                                                                                       |

The `pve:expected_node` record in the same `pve-expected-nodes` file lists `pve-next` and the node named in that secret. The `pve NVMe reports` panel of the Hardware health dashboard shows only the nodes it lists and keeps a silent one shown until it is retired, so taking a name out of the field also takes that node off the panel: after Flux applies the change, it leaves at the dashboard's first refresh (every 5 minutes) once the record has not named it for 2 minutes 30 seconds, since the panel reads the last 2 minutes of the record as VictoriaMetrics evaluates it, 30 seconds behind the clock. A further node needs a line in the record as well. If the record stops arriving, the panel says so and falls back to every node that pushed in the last 7 days.

A stopped guest has no alert: the Pi-hole and tailscale containers have their own, and the development VMs may be off on purpose. If the host itself goes down, so do Grafana and the alerts (k8s-main runs on it), which the Healthchecks.io heartbeat covers. `yarn nx run pve:test` unit-tests every rule with `vmalert-tool`.

### 12. Storage bridge ([`tasks/storage-bridge.yml`](src/deploy/tasks/storage-bridge.yml))

Carries the storage network between the NAS and k8s-main (VLAN 20, `192.168.20.0/29`, no gateway, no DHCP). Before the cutover, iSCSI shared one flat network with everything else, so a UniFi firewall rule could not filter it; the separate segment can. The spare physical port of pve-next goes into its own bridge, `vmbr1`, with no address and no VLAN tag. UniFi puts the switch port into VLAN 20 ([apps/unifi](../unifi/README.md)), so the guest sees an untagged storage network, and k8s-main gets a second NIC on `vmbr1` ([resources/k8s](../../resources/k8s/README.md)). The host itself is not on the storage network. `vmbr0` and `/etc/network/interfaces` are not touched, and `ifreload --all` is never run: only `ifup vmbr1`.

It is a separate playbook, not part of `deploy`, and the old `storage` tag of `index.yml` (Proxmox storage) is not used.

**Cabled, and in use.** The spare port was plugged in on 2026-12-15. Writing the bridge needs no cable (a bridge over a port without a link is valid), so that step can go first. The link check waits for the captain to run it with `STORAGE_LINKS_CABLED=confirmed` and is reported as `PAUSED` otherwise. Nothing in this app moves traffic onto the storage network; that is the cutover in [`infrastructure/base/truenas-csi`](../../infrastructure/base/truenas-csi/README.md).

**The spare port is not a default: read it from the host before any write.** On 2026-12-15 the captain's reading named nic1 as the spare port, in its own bridge. Read it again. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```bash
OP_VAULT=home-ops yarn nx run pve:probe-storage            # read-only: every physical port, its link, speed, address and bridge
PVE_STORAGE_NIC=<port> OP_VAULT=home-ops yarn nx run pve:deploy-storage     # reports what it would write, writes nothing
PVE_STORAGE_NIC=<port> PVE_STORAGE_BRIDGE=apply OP_VAULT=home-ops yarn nx run pve:deploy-storage   # writes the bridge, brings up vmbr1
PVE_STORAGE_NIC=<port> OP_VAULT=home-ops yarn nx run pve:verify-storage     # PASS or FAIL per check, read-only
STORAGE_LINKS_CABLED=confirmed PVE_STORAGE_NIC=<port> OP_VAULT=home-ops yarn nx run pve:verify-storage   # once the cable is in: adds the link check
PVE_NODE=pve-node-2 PVE_STORAGE_NIC=<port> STORAGE_LINKS_CABLED=confirmed OP_VAULT=home-ops yarn nx run pve:verify-node-ready   # read-only: the storage checks, the snippet k8s-main boots with, and each port's negotiated speed
```

The spare port is the one that is in no bridge, has no address and is not configured as a port of any bridge. The probe also shows the speed: pve-next has a 10G and a 2.5G port, and a 2.5G port caps the storage link at 2.5G. Today everything sits on a 1G switch, so expect 1G until the rack install.

What the play checks before it writes anything, and refuses on:

- the port is not a physical port of the host, or does not exist;
- the port is already a port of a bridge, or configured as one in any interfaces file (so the port `vmbr0` uses is refused);
- the port holds an address;
- `vmbr1` already has another physical port (an entry whose `/sys/class/net/<port>/device` exists), or holds the default route. A guest's tap or veth on `vmbr1`, such as k8s-main's `tap120144i1`, never counts, so the play does not refuse while k8s-main runs.

It writes `/etc/network/interfaces.d/storage` (picked up by the `source` line in `interfaces.j2`), checks it with `ifreload --all --syntax-check`, and runs `ifup vmbr1`. When the check or `ifup` fails the previous file is put back, or the new one removed. `verify-storage` checks that the port exists, `vmbr1` has exactly that physical port (guest ports are ignored) and no address, `/etc/network/interfaces.d/storage` is a regular file with the text this app writes, the default route is still on the management bridge, and (with the cable confirmed) the link is up, with its speed. A FIFO, a link, a directory or a device at that path fails the file check: `verify-storage` does not wait for it or read it, and the other checks still print their result.

Confirmed on 2026-12-15: the spare port is nic1, it sits in its own bridge `vmbr1` that round 1 wrote and brought up on pve-next, and it linked at 1000 Mbit/s. Unconfirmed: that `ifup vmbr1` leaves `vmbr0` untouched on the real host, which the link and bridge checks above would show. The tests run the task files on localhost against a fake `/sys/class/net`, saved `ip -j` answers and stand-in `ifup` and `ifreload`, so they do not show the real host's behaviour.

`probe-storage` lists each bridge's physical ports apart from its other ports (taps, veths, bridges), which the checks above ignore.

#### Moving `vmbr1` to another port

Use this to move storage from one physical port to another, for example nic1 to a new card's port, while k8s-main runs. The play judges only physical ports, so the guest's tap may stay in `vmbr1`. Storage pauses from step 3 until the link is up in step 6. `deploy-storage` keeps no backup file in `/etc/network/interfaces.d`, because ifupdown2 imports every file there and joins the `bridge-ports` of each `vmbr1` stanza; before the first move, check that `ls /etc/network/interfaces.d` shows only `storage`.

The storage port guard (section 13) is built for the I226-V chip of nic1 and refuses any other chip as `no_identity`, so it has to leave before the port does, and it does not guard the new port.

1. While nic1 is still healthy, retire the guard: steps 1 to 3 of the [guard rollback](#storage-port-guard-rollback). A guard that is still running would put nic1 back into `vmbr1` after step 3.
2. Read the new port with `probe-storage` and make sure it is free (no bridge, no address). Pin its name first if it has a changing one.
3. Take the old port out of the bridge, at the console or over the management bridge: `ip link set <old> nomaster`.
4. Write the bridge with the new port: `PVE_STORAGE_NIC=<new> PVE_STORAGE_BRIDGE=apply OP_VAULT=home-ops yarn nx run pve:deploy-storage`. It refuses while another physical port is in `vmbr1`, and a failed syntax check or `ifup` puts the previous file back (a file this run created is removed, a directory or link at that path is refused and never touched) and, after a failed `ifup`, takes the new port back out of the bridge with `ip link set <new> nomaster`.
5. Read the live bridge membership, and move the cable only on a match: `ls /sys/class/net/vmbr1/brif` must succeed and list `<new>` as the only physical port (a name with a `/sys/class/net/<name>/device` entry) together with k8s-main's tap (`tap120144i1`). Every other result is a stop and never permission to move the cable: a listing that fails or a missing `vmbr1`, only the tap and no physical port, the old port still listed, a second physical port, or the tap missing. After a stop the apply has succeeded, so the new stanza is on disk and the way back is the **Step 5 check failed** entry below, not the one for a failed step 4. On a match, move the cable from the old port to the new one (same switch port).
6. Check: `STORAGE_LINKS_CABLED=confirmed PVE_STORAGE_NIC=<new> OP_VAULT=home-ops yarn nx run pve:verify-storage`. It passes only when `<new>` is the one physical port of `vmbr1`.

Way back, by how far the move got:

- **Before step 3** (nothing moved): reinstall the guard with `PVE_STORAGE_NIC=<old> OP_VAULT=home-ops yarn nx run pve:deploy-storage-guard`. Leave a new card out if it was the cause.
- **Step 4 failed** (the cable is still in the old port): the play takes the new port out of `vmbr1` itself and says so only after reading it back; when it says `<new>` IS STILL A PORT OF `vmbr1`, run `ip link set <new> nomaster` yourself. Whatever it said, read the bridge before going on: `ls /sys/class/net/vmbr1/brif` must not list `<new>` (a port with no carrier can still be in the bridge, so `NO-CARRIER` proves nothing). Then put the old port back with `ip link set <old> master vmbr1` and `ip link set <old> up`, check with `verify-storage` for `<old>`, then reinstall the guard as above.
- **Step 5 check failed** (the apply succeeded, so `/etc/network/interfaces.d/storage` already holds the new port; the cable is still in the old port, leave it there): putting the old port back with `ip link set` alone would leave the new stanza on disk, to attach the new port again at the next boot or `ifup`. Reapply the old stanza instead. First `ip link set <new> nomaster`, then read `ls /sys/class/net/vmbr1/brif` again. If `<old>` is now the only physical port, leave it attached and do not take it down by hand: the live path is already the old one, and only the stanza on disk needs rewriting. If no physical port is listed, the play attaches `<old>` itself. If any other physical port is listed, stop and look. Then run `PVE_STORAGE_NIC=<old> PVE_STORAGE_BRIDGE=apply OP_VAULT=home-ops yarn nx run pve:deploy-storage`, the same rollback as below, which rewrites the old stanza. Storage counts as restored only when `ls /sys/class/net/vmbr1/brif` lists `<old>` as its only physical port and lists k8s-main's tap `tap120144i1`, and `verify-storage` for `<old>` passes. Then reinstall the guard as above.
- **After step 5 (cable moved):** move the cable back to the old port, `ip link set <new> nomaster`, run `deploy-storage` with `PVE_STORAGE_NIC=<old>`, check with `verify-storage` for `<old>`, then reinstall the guard as above.

#### Storage bridge rollback

At the console or over the management bridge: `ifdown vmbr1`, remove `/etc/network/interfaces.d/storage`, and remove the second NIC from k8s-main first (`yarn nx run resource-k8s:vm-plan` shows the change). The management bridge is not involved.

### 13. Storage port guard ([`tasks/storage-guard.yml`](src/deploy/tasks/storage-guard.yml))

On Dec 21 the storage port (nic1, an Intel I226-V chip) lost its PCIe link to the CPU: the kernel logged `PCIe link lost, device now detached`, the chip stopped answering, and every iSCSI disk of the cluster stalled until the chip was removed and rescanned by hand 6 hours later. The hand repair took 20 seconds. The guard is meant to repair the port within a minute; that time is intended and has not been measured on the real host, and disks can stall while the port is down. How long the cluster waits for its disks has not been checked here either. This is a known fault of these chips; power saving probably triggers it, which is not proven. The guard repairs the port by itself and turns the power saving off. It needs no restart and changes no kernel command line.

- [`files/storage-guard.py`](src/deploy/files/storage-guard.py) (python3 standard library, plus `ip`, `journalctl` and `ethtool`) runs from `storage-guard.timer` every 15 seconds, with state in `/var/lib/storage-guard`.
- **It acts only on proof the chip is gone:** its PCI config space reads all ones (read three times, half a second apart), or the kernel logged the igc loss line for its address (the line reads `igc <address> <nic>: PCIe link lost, device now detached`, with or without the interface name; a line of another driver or with another payload, such as `PCIe link lost counter reset`, never counts) after the last journal position the guard recorded (it reads the journal by cursor, one record at a time, and ignores lines older than its last repair). A chip that is missing from sysfs with neither of these is reported as `unreadable` and is not touched. No carrier and a slow link are reported in the metrics and never repaired: a pulled cable is not a lost chip.
- **The repair is the hand repair:** write `1` to the chip's `remove`, then to the `rescan` file of the learned bus (`/sys/class/pci_bus/<bus>/rescan`, the bus behind the parent port, never the parent port's own `rescan`, which scans wider); only if the chip is still missing after 8 seconds, to `/sys/bus/pci/rescan` (the whole bus). Then it checks the chip came back with the learned ids, driver and hardware address, turns power saving off again, puts the NIC back into the storage bridge (`ip link set <nic> master <bridge>`), brings it up, and checks driver, bridge, up state, carrier and speed. The intended time is about 20 seconds from the start of the check that saw the loss, which comes up to 15 seconds after the loss itself, and the guard stops starting new steps once a try has used 40 seconds counted from the start of that check, which leaves room for the up to 15 seconds the timer waits and its 1 second accuracy, so a try that uses its whole budget still ends under a minute after the loss (it also gives each command only the time left). No time here has been measured on the real host, and a single write to a stuck device cannot be interrupted and may take longer, so the 40 seconds is not a hard cut-off; the service has a 2 minute limit. Recovery in under a minute is intended and has not been proved with a physical NIC and an iSCSI write; no fault was injected on the production host. The fault and the try are written to `state.json` before the first PCI write, so a repair cut short (a crash, a reboot) is counted and resumed. Each step is decided from what the host shows then: the guard removes a chip only on one of two independent triggers, each checked at the moment of removal together with the exact identity: a fresh kernel loss line for it (the exact igc line of the learned chip), whether or not its config space answers, or its config space reading all ones now. An all-ones read of an earlier moment, or a saved fault alone, never removes a chip that answers again, and only the bridge step is finished. A hand repair is stricter than the guard: an operator never removes an answering chip by hand.
- **At most three tries.** A try that does not bring the chip back, or whose bridge step fails, counts; a repair that does resets the count. After the third failed try in a row the guard halts and does nothing until `reset` (below), even after a reboot.
- **The identity is learned, never typed in.** While the NIC is healthy (chip answering, driver bound, NIC in the bridge, vendor and device id the I226-V's `8086:125c`, parent a PCI bridge) the guard reads the chip's PCI address and its parent port from the NIC's sysfs links, and keeps them in `state.json`. It guesses no port. When the NIC is not the I226-V, has no parent port to rescan, or is not in the bridge, the state is `no_identity` and nothing is written. When what comes back after a repair is not what was learned (other ids, other parent, other hardware address, wrong name), the guard halts with `identity_mismatch` and does not touch the bridge. The same exact-device check runs before every write, power saving included, and the chip must also answer (not read all ones or fail to read) before the power saving, bridge and up writes and before the final success. An unreadable or damaged `state.json` halts the guard (reason `state`) instead of starting over. `PVE_STORAGE_NIC` has no default here either.
- **Power saving off.** At the first run after each boot, on `power`, and after each repair, the guard writes `0` to the ASPM and clock power management files in the `link/` directory of the chip and of its parent port (`l0s_aspm`, `l1_aspm`, `l1_1_aspm`, `l1_2_aspm`, `l1_1_pcipm`, `l1_2_pcipm`, `clkpm`) and `on` to their `power/control`, for those two devices only. It logs the state it found first (`journalctl -u storage-guard`, and `power_found_first` in `status`). Files a link does not have are skipped. A file that cannot be written or read back makes the state `unknown`, not off: `status` reports `power_saving_off` only when every setting was read back as off, and the `power` command exits non-zero until then. These settings last until the next reboot, which is why the guard writes them again at each start; the kernel command line is untouched.
- **What it will not do.** It writes only after a check that the chip, its parent port and its bus are the learned ones and that the network name still belongs to that chip. A chip that answers while its network port is missing is reported as `unreadable`, not repaired, because its hardware address cannot be checked. A chip that is on the bus but silent after the bus rescan gets no whole-bus rescan: that is for a chip that is absent. A repair counts as finished only after the driver, the bridge membership and the administrative up state of the port are read back. `reset` keeps the fault of the same chip; `reset --forget-identity` also drops the learned chip, its fault and its power record, so the next healthy chip is learned from scratch. The kernel log is read from a saved position; after `reset` or an empty journal only records written later count. `status` shows `chip` (`answering`, `all-ones`, `missing`, `unreadable`), `identity_confirmed` and `power_saving_off`, which is true only when the live chip and its parent were read back.
- **Series** (labels `host`, `nic`), pushed to VictoriaMetrics like the NVMe health series: `storage_guard_state{state}` (`ok`, `lost`, `halted`, `no_identity`, `identity_mismatch`, `unreadable`; one is 1), `storage_guard_repairs_total`, `storage_guard_repairs_succeeded_total`, `storage_guard_failed_tries`, `storage_guard_last_repair_timestamp_seconds`, `storage_guard_last_repair_verified`, `storage_guard_repair_event{repair="<start time>"}` (pushed for 30 minutes after each repair), `storage_guard_link_carrier`, `storage_guard_link_speed_mbps`, `storage_guard_power_saving_items_on`, `storage_guard_power_saving_unknown` and the heartbeat `storage_guard_heartbeat_timestamp_seconds`, written last.
- **Rules**, in the `pve-storage-guard` group of [`pve-vmrules.yaml`](../../deployments/production/alerting/pve-vmrules.yaml), both warnings: `PVEStoragePortRepaired` (one alert per repair, from its `storage_guard_repair_event` series, so back-to-back repairs and late samples each warn; Alertmanager routes it with `group_by: ["..."]`, so each repair is its own notification) and `PVEStorageGuardSilent` (a guard that has reported once and has pushed no heartbeat for 8 minutes). The silent rule rests on a record kept in the rule file itself, one line per guard in the expression of `PVEStorageGuardSilent` (the `pve-next` / `nic1` line shows the shape), not on the metrics store, so neither the store's 2 year retention, an evaluator outage nor a guard that stays stopped can end it. The record is maintained by hand: after the first deploy, once the guard's first `storage_guard_heartbeat_timestamp_seconds` is seen in the store (the deploy does not query it; look it up after the install), add the guard's line and merge it; until a line exists nothing fires, so nothing fires before the first deploy. The `pve-next` / `nic1` line is in the record from the enrollment change; the warning takes effect once the merged rules reach the cluster. The warning then stays until the guard reports again or its line is deleted. To retire a guard for good, stop it, then delete its line and merge that change; a late heartbeat or a queued write cannot bring it back. A guard whose line was never added is not watched. The warning cannot tell a stopped guard from metrics that do not arrive while the guard still runs; its text says so, and a repair alert says an attempt happened, not that it worked. `yarn nx run pve:test` unit-tests them. The metrics store sits on the NAS behind the same link, so these alerts can arrive late or not at all while the port is down; the guard works without them.

```bash
PVE_STORAGE_NIC=<port> OP_VAULT=home-ops yarn nx run pve:deploy-storage-guard  # installs the guard, touches nothing else
```

It is a separate playbook, not part of `deploy` and not run from an agent session. It runs on `pve-next` only: a node's port is not the I226-V, so the play refuses any other `PVE_NODE`. It logs in as the admin user, installs the script and two systemd units, runs the guard once, turns the power saving off and ends by printing whether the guard runs and power saving is off, plus the NIC's driver and firmware version from `ethtool -i` (read-only; nobody has read it on this host yet, and no firmware or BIOS is changed). The play always prints the state it found, and fails when the guard does not run or a setting is on or cannot be read. When the play fails, including during the install steps, it tries to disarm the timer only when this run reached the step that arms it and systemd showed the timer as inactive and either disabled or not loaded at all, as on a clean host with no timer unit yet (an already installed guard, or one whose state could not be read, is never stopped), then reads back what systemd says about the timer (enabled and active) and prints it with the verdict, so the output shows whether the guard is still armed. A failed re-run leaves the installed guard running. It is safe to run again.

On the host (as root):

```bash
python3 /usr/local/lib/storage-guard/storage-guard.py --nic <port> --bridge vmbr1 status   # state, found power saving, ethtool -i
journalctl -u storage-guard                                                                 # what it saw and did
python3 /usr/local/lib/storage-guard/storage-guard.py --nic <port> --bridge vmbr1 reset     # after a halt: act again
python3 /usr/local/lib/storage-guard/storage-guard.py --nic <port> --bridge vmbr1 reset --forget-identity   # also learn the chip again
```

#### Storage port guard rollback

Stop the guard first and remove its recovery state last, so a repair in progress is never cut off with its record gone:

1. `systemctl disable --now storage-guard.timer`, then wait until `systemctl is-active storage-guard.service` no longer says `activating` or `active`. The service has a 2 minute limit; if it is still running, stop it with `systemctl stop storage-guard.service` and wait again. A stopped service can be left in the `failed` state: run `systemctl reset-failed storage-guard.service`. Go on only when `systemctl show -p ActiveState --value storage-guard.service` prints `inactive` or `failed` and the same for `storage-guard.timer` prints `inactive`; the guard holds no lock any more at that point. A stop cannot cut off a write the kernel already started, so the time a stop takes is not bounded here.
2. Read what the guard left: `python3 /usr/local/lib/storage-guard/storage-guard.py --nic <port> --bridge vmbr1 status`, and choose exactly one branch from `chip` together with `topology` (the learned ids, parent port and network name, which a lost chip can still match): `answering` with `match` is an answering exact chip, which you never remove by hand: finish a saved fault with `ip link set <port> master vmbr1` and `ip link set <port> up`; `all-ones` with `match` is a lost chip: do the hand repair below from the removal; `missing` with `gone` is an absent chip below the learned parent: do the hand repair from the bus rescan, with no removal; anything else (`unreadable`, `mismatch`, `partial`, an unknown identity) makes no write at all: stop and look. Run `status` again right before each write (the removal, each rescan, the bridge command and the up command), and use only the branch it shows then; `topology` `changing`, or any value not named above, means stop and make no further write; a chip that came back answering turns the rest into the bridge steps. Then check the link (step 3) before going on.
3. Only then remove `/etc/systemd/system/storage-guard.service`, `/etc/systemd/system/storage-guard.timer`, `/usr/local/lib/storage-guard` and `/var/lib/storage-guard`, and run `systemctl daemon-reload`. Before deleting `/var/lib/storage-guard`, check that the storage link works (`ip -br link show <port>` shows `UP` with carrier, and the port is in `vmbr1`). A reboot puts the power saving settings back to the kernel's; nothing else was changed.

The hand repair, only for the branches of step 2 that name it, in the same order as the guard's, with the learned chip address, its parent port and the bus behind it (`status` shows them as `bdf`, `parent` and `bus` under `identity`). Removal: only on `all-ones` with `match` from a `status` read taken right before it; a path that merely exists, an older read or `identity_confirmed` (which is false for a lost chip) is not enough: `echo 1 > /sys/bus/pci/devices/<chip>/remove`. Then `echo 1 > /sys/class/pci_bus/<bus>/rescan`; only if the chip is still missing (`missing` with `gone` in a fresh `status`) after a few seconds, `echo 1 > /sys/bus/pci/rescan`; then `ip link set <port> master vmbr1` and `ip link set <port> up`.

### Proxmox guests

[`src/deploy/guest-observability.yml`](src/deploy/guest-observability.yml) sends the logs of the
LXC containers and Linux VMs on this host to VictoriaLogs. It runs the same
[`tasks/logs.yml`](src/deploy/tasks/logs.yml) as the host: install `rsyslog` if the guest has none,
forward everything to the cluster as RFC 5424 over TCP, check the whole rsyslog configuration with
`rsyslogd -N1` and roll back a config that does not load. In LXC containers it also comments out
the `imklog` module in `/etc/rsyslog.conf`, because an unprivileged container cannot read
`/proc/kmsg` and the module would log a permission error on every start. A guest's journal reaches rsyslog on
Debian and Ubuntu by default, so services that only log to journald are forwarded too. An Ubuntu 24.04 container needs
[one more rule](#the-journal-of-an-ubuntu-2404-container) for that, which the same tasks add. Guests have no
metric server, so nothing else is installed or changed. Each guest's logs carry a display name
(`pihole-1`, `pihole-2`, `tailscale`, `k8s-node`) from `guestNames` in
`scripts/deploy-guest-observability.ts` as their `hostname`, through rsyslog's `localHostname`, so a
guest whose OS hostname is `localhost` or blank still shows as a distinct host. OS hostnames are not
changed, and the Proxmox host's logs keep its own hostname. The target reaches each guest
directly by its address and does not use the Proxmox host, so it needs no change for pve-next.

The Pi-hole query log and FTL log are plain files, not syslog, so they are not in this stream. [`apps/pihole`](../pihole/README.md#observability) forwards them with rsyslog `imfile` under the same `pihole-1` and `pihole-2` host names.

On the Kubernetes node only, the same target also runs
[`quiet-pod-link-events.yml`](../../resources/k8s/src/deployment/tasks/quiet-pod-link-events.yml)
(shared with the node prep playbook, `prepare.yml`). Every pod start creates and deletes a veth link, and
a short-lived pod (the `incident-ack-sync` job, once a minute, before it became a Deployment) made `networkd-dispatcher` run
`networkctl` on a link that was already gone, logging `Interface "vethXXXX" not found.` plus
`systemd-networkd` link lines. The task masks `networkd-dispatcher` (nothing on the node uses it) and caps
`systemd-networkd` at `LogLevelMax=notice`, so warnings and errors for the real uplink still log. It
restarts `systemd-networkd` only when the drop-in changes; the netplan addresses and routes stay in place.
`Unmanaged=yes` on the veth links does not help, because they are already unmanaged and the dispatcher still fires.

`yarn nx run pve:deploy-guest-observability` targets the guests this repo manages: the two Pi-hole
containers (`pihole/ip` on this host, `pihole2/ip` on the TrueNAS NAS, which it reaches by address, see
[`apps/pihole`](../pihole/README.md#pi-hole-2-on-truenas)), the Tailscale container (`tailscale/ip`) and the Kubernetes
node VM (`k8s/ip`). It is safe to run any time and again after provisioning a guest. Not from an agent
session. These guests need a manual step:

| Guest                               | Why                          | What to do                                                                                                      |
| ----------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Any guest created in the Proxmox UI | The repo does not manage it. | Add its address and display name to `guestNames` in `scripts/deploy-guest-observability.ts` and run the target. |

A guest that is not a Debian or Ubuntu system with `apt` (an appliance image, for one) needs its own
rsyslog or syslog forwarder, pointed at the same node and port.

#### The journal of an Ubuntu 24.04 container

The kernel that Proxmox VE 9 runs checks journald's hand-over to rsyslog against rsyslogd's AppArmor profile, and
Ubuntu 24.04's profile does not allow it in a container ([Launchpad #2123821](https://bugs.launchpad.net/bugs/2123821)).
Without the missing rule the container sends the lines of its boot and then nothing. `rsyslog.service` stays active and
connected, so only the Proxmox host's kernel log shows it. In VictoriaLogs:

```text
hostname:=pve-next "DENIED" "rsyslogd" "journal/dev-log" | stats by (_time:1d) count()
```

[`tasks/rsyslog-apparmor.yml`](src/deploy/tasks/rsyslog-apparmor.yml) adds the rule to
`/etc/apparmor.d/local/usr.sbin.rsyslogd`, loads the profile and restarts `syslog.socket`. The container does not need a
restart, and the rule is still there after one. Restarting rsyslog alone is not enough: the socket keeps the old profile
until systemd makes a new one. A guest with no such profile (Debian) or with AppArmor off is left alone.

## Manual steps that cannot be automated

These need a human at the machine (or its console), not this playbook:

- **The bare-metal Proxmox VE 9.3 ISO install itself**, with DHCP and the host name
  `pve-next` - see [Proxmox's installer docs](https://pve.proxmox.com/pve-docs/pve-admin-guide.html#chapter_installation).
- **Physically installing the RTX 5080** and, in the BIOS/UEFI, enabling the IOMMU (VT-d or
  AMD-Vi) and Above 4G Decoding, with CSM off. If a VM fails with `1:1 IOMMU mapping`, also
  turn off "Kernel DMA Protection" and "Pre-boot DMA Protection". No script can reach
  firmware settings.
- **A DHCP reservation** for pve-next on the router, so its address stays put.
- **Copying the encryption key of the old backups** from the old host
  (`/etc/pve/priv/storage/truenas-pbs.enc`) to `/etc/pve/priv/storage/pbs-nas.enc` on pve-next, and
  keeping a copy in 1Password - see
  [Restoring guests from the old backups](#restoring-guests-from-the-old-backups).
- **The SMTP relay** for the backup failure mail - see [Backup job](#6-backup-job-tasksbackup-jobyml).
- **Creating the TrueNAS SMB share and its user** for the `isos` dataset, if they do not
  exist, and putting their names and password into the `pve-next-iso` 1Password item. The
  repo does not define them.
- **The NUT server and UPS name**, and allowing pve-next as a client - see [NUT monitor account and UPS name](#nut-monitor-account-and-ups-name).
- **The reboot(s)** needed after the GPU and network changes - a manually supervised step
  with console access. Confirm SSH access survives the network step before rebooting for
  the GPU changes, so a stacked failure doesn't leave two things to debug at the console.
- **Confirming the BMC's remote console works** (pve-next has an ASUS IPMI Expansion Card),
  or that someone is at the physical console, before a restart, a network change or a BIOS update.

## A drive for VM disks

`pve-node-2` has one drive, for its own system and for the VM disks. It was too slow for `etcd` beside a load, so
`k8s-main` gets a drive of its own there: a WD_BLACK SN850X of 2 TB.

### Before you open the computer

- **The slot.** `M2_2` on the board. The board also has `M2_1`, which holds the drive that the node starts from: leave that
  one alone. [`pve-node-2:board`](../../scripts/bin/home-ops-jobs.md#the-k8s-main-moves-reads) reads which slot is in use,
  but only a look inside shows that `M2_2` is empty.
- **The speed.** The processor supports only PCIe 3.0, so the drive runs at about half of its rated speed. No BIOS setting
  changes that, and no BIOS update: the newest versions support only newer processors.
- **What stops.** Every guest of `pve-node-2`: `k8s-ci`, which starts again with the node, and `windows-ci`, which does not.
  Guests on `pve-next` keep running, and the cluster keeps its majority with `pve-next` and the vote on the NAS.
- **When.** Not in the evening from 9 PM on, when the backups and then the updates run, and not while a CI job runs.
- **Alerts.** `PVENVMeHealthMetricsMissing` and `PVEExpectedNodeMetricsMissing` can fire while the node is off. They clear
  when it is back.

### Fit it

You need a small Phillips screwdriver, and an M.2 screw in case the board has none.

1. Press the power button once and let go. Proxmox stops the guests first, so it can take some minutes. Do not hold the
   button: that cuts the power.
2. When the computer is off, switch off the power supply or pull its cable. Wait until the lights on the board are out.
3. Touch bare metal of the case before you touch the board or the drive.
4. Look at `M2_2`:
   - It is empty. When it holds something, stop: close the computer and start it again.
   - The standoff is at 80 mm, the length of this drive, and has a screw.
   - No card or cable is in the way. The drive is about 2.4 mm high without a heatsink and 8.9 mm with one, and a long card
     above it needs that room.
5. Put the drive in at a slant, press it flat and fasten the screw. Do not force it.
6. Check that every card still sits firmly in its slot and that every cable is in. Close the computer, connect the power
   and start it.
7. If the node is not back on the network after 10 minutes, do not cut the power: its guests can run without a network.
   Connect a screen and a keyboard to it.
   - It shows a login prompt: sign in there, run `poweroff` and wait until the computer is off. Proxmox stops the guests
     first.
   - It stays in the BIOS or in the boot menu: Proxmox did not start, so no guest runs. Hold the power button until the
     computer is off.
   - It shows anything else, or nothing: a guest can run. Press the power button once, let go and wait 10 minutes. If the
     computer is still on then, leave it on and tell a crew what the screen shows.

   Once it is off, switch off the power supply, take the new drive out and start the computer again. Nothing on the node
   needs that drive yet.

When `M2_2` cannot take the drive, the second choice is a card that holds one M.2 drive, in the slot `PCIE1`.

### Check it, test it, give it its storage

A crew runs steps 1 and 2 as jobs on firstmate, approved from a phone. Only step 3 is Andrew's.

1. The [jobs](../../scripts/bin/home-ops-jobs.md#the-k8s-main-moves-reads) `pve-node-2:drive` and `pve-node-2:board`: the
   node is back, the new drive is healthy and no storage is on it, and it has four lanes at PCIe 3.0.
2. The job [`pve-node-2:disk-sync`](../../scripts/bin/home-ops-jobs.md#the-disk-sync-test-of-pve-node-2), at a time when no
   CI job runs on the node: the drive is blank and fast enough. It takes up to half an hour, most of it to read the whole
   drive. Without `STAGE=OK`, stop here. The drive can stay where it is.
3. Andrew gives the drive its storage with one command on the MacBook Pro. The storage is an entry that both nodes read, so
   no job does it:

```bash
PVE_NODE=pve-node-2 PVE_VM_DRIVE=apply OP_VAULT=home-ops yarn nx run pve:add-vm-drive --output-style=stream
```

The command reads the whole drive again, so keep the MacBook Pro awake for 10 to 20 minutes. It refuses unless this is the
drive that the test in step 2 measured to its end, and nothing else was written on it. Then it makes an LVM thin pool over the
whole drive and the storage `nvme-vm` for this node alone. It ends with `PASS` once the storage is an active pool on that
drive and on no other. Run again, it only checks that. No VM moves and nothing restarts.

The command cannot see whether the test passed, only that one came to its end on this drive. So do not run it unless the last
run of step 2 ended with `STAGE=OK`.

Nobody else may use the drive from step 2 until this command has ended. Nothing blocks another program that starts to write on
it during the test or while Proxmox makes the storage, and the test erases what such a program wrote in its place.

- If the connection breaks while it reads, it made nothing. The read on the node ends by itself within 25 minutes. Run the
  command again after that.
- If it fails, its message says whether it asked Proxmox to make the storage. When it did, a part of it can be there, and
  another run does not finish it. Let a crew look with `pve-node-2:drive` first.

Without `PVE_VM_DRIVE=apply` the command only says what it would make. You do not need that run first.

To undo it while no disk is on `nvme-vm`: in Proxmox, open the node, then Disks, LVM-Thin, choose `nvme-vm`, then More,
Destroy, with both boxes ticked. That erases the drive.

The Windows CI machine does not wait for the drive, and the drive does not wait for it. After the node was off, send no job to
`windows-ci` until the job [`windows-ci:probe`](../../scripts/bin/home-ops-jobs.md#windows-ci) passes. `k8s-ci` starts again
by itself.

## Updating the BIOS

Nothing in this repo flashes firmware, so a BIOS update is a step at pve-next's console. It stops every guest on pve-next for about 30 minutes, including the Kubernetes node `k8s-main`, `firstmate-vm` and `windows-dev`, so plan it for a time those guests can stop.

pve-next's board is an ASUS ProArt X870E-CREATOR WIFI. This section covers its BIOS. The update it describes is BIOS 2604 (released Nov 26, 2026). BIOS 2604 is upkeep at a planned restart, not a fix for the storage chip dropping off the PCIe bus; the [storage port guard](#13-storage-port-guard-tasksstorage-guardyml) handles that. The onboard network chips are not updated (see [Not updated](#not-updated-the-onboard-network-chips)).

### Read the running version

Both reads need no login to the host. Find the VictoriaMetrics and VictoriaLogs UIDs with `timeout 20 gcx datasources list`; they are generated, so do not copy them from here. Keep each UID in double quotes, so the shell does not read `<...>` as a redirection.

The BIOS version comes from two node exporters on this board: the Tailscale guest (`job="exitnode-host"`) and the Pi-hole 1 guest (`job="pihole-host"`). Each reports the DMI of the board it runs on. Read each one by its own scrape labels. Each query should return one series whose `bios_version` is the running version (2402 before the flash):

```bash
timeout 20 gcx metrics query -d "<victoriametrics-uid>" 'node_dmi_info{job="exitnode-host",host="tailscale",board_name="ProArt X870E-CREATOR WIFI"}'
timeout 20 gcx metrics query -d "<victoriametrics-uid>" 'node_dmi_info{job="pihole-host",pihole="pihole-1",board_name="ProArt X870E-CREATOR WIFI"}'
```

The kernel also writes the version at every boot. The `DMI:` line of pve-next's kernel log shows the BIOS the host booted with, and it changes only after a restart:

```bash
timeout 20 gcx api "/api/datasources/proxy/uid/<victorialogs-uid>/select/logsql/query" \
  -d 'query=hostname:="pve-next" AND app_name:="kernel" AND "DMI:" AND "ProArt X870E"&start=30d&limit=3' \
  -H 'Content-Type: application/x-www-form-urlencoded' -o json
```

### Get the file and check it

1. Download BIOS 2604 for the board, the ZIP named `ProArt-X870E-CREATOR-WIFI-ASUS-2604.ZIP`, from ASUS's support page for the ProArt X870E-CREATOR WIFI (its BIOS tab). Read its release notes first.
2. Verify the ZIP against its SHA-256, `5d3f4e5ad8dae7f10cec13ac218031eeba076642bc8089929d806f35f4c138e9`, which is the digest ASUS's release record gives for that ZIP. Do not go on if the hash does not match.
3. Extract the `.CAP` file from the ZIP. Record its SHA-256 now; the FlashBack steps compare against it.
4. Copy only the `.CAP` file to the top level of a USB stick formatted as FAT32. Keep nothing else on it. The ZIP does not go on the stick.

### Settings to note before, and set back after

The flash can reset these settings. Before the flash, write down the current value of each. After the flash, set each back to its noted value (GPU passthrough needs them):

- SVM Mode
- IOMMU (VT-d or AMD-Vi)
- Above 4G Decoding
- CSM (it must be off)
- Kernel DMA Protection
- Pre-boot DMA Protection

### Before the shutdown

Before the flash shuts pve-next down, confirm a way back in that does not need pve-next to boot. Check it works, not just that it exists:

- Sign in to the BMC card's web page, open its remote console, and confirm the console shows the screen and takes keyboard input; or
- have someone at pve-next's physical console, with a keyboard and monitor connected.

Do not start the flash without one of them.

### Flash at the console

1. Reboot pve-next from its console with the stick in a USB port, and open the BIOS setup.
2. Start EZ Flash 3, choose the `.CAP` file on the stick, and let the flash finish. Do not power off or reset while it runs. If EZ Flash 3 rejects the file, check the file and the stick against the steps above; do not switch to FlashBack for that.
3. Set the settings above back to their noted values, then boot.

### FlashBack, only for a board that will not start

Use this only when pve-next does not start after the flash (no display and no POST). It is not a fallback for a file that EZ Flash 3 rejects. The steps follow ASUS's BIOS FlashBack section (2.7) of the [ProArt X870E-CREATOR WIFI user manual (E23930)](https://dlcdnets.asus.com/pub/ASUS/mb/SocketAM5/ProArt_X870E-CREATOR_WIFI/E23930_ProArt_X870E-CREATOR_WIFI_EM_WEB.pdf#page=26).

Prepare the verified `A5560.CAP` before the outage, not during it:

1. Rename the extracted `.CAP` file to `A5560.CAP`, the name ASUS's release notes give for this release (they say to rename it with ASUS's BIOSRenamer tool). Then compare the renamed file's SHA-256 with the value recorded when it was extracted. Use it only when they match.
2. Copy the renamed file to the top level of a FAT32 stick with nothing else on it.

During the outage:

3. Plug the stick into the dedicated BIOS FlashBack port that the manual marks. Use that port only.
4. Plug in the power supply and switch it on with the PC switched off. Do not start the system.
5. Press and hold the BIOS FlashBack button for three seconds, until its light blinks three times. Let go.
6. Wait for the update to finish. The light goes out on success. A steady light that stays on after the light has blinked for five seconds means the flash failed: restart the system to turn the light off, check the capsule name and the stick, and run the steps again. Do not unplug the stick or the power, or press Clear CMOS, while the update runs.
7. Power on, then set the settings above back to their noted values.

### Checks after the flash

Run these after the restart, in order. The storage guard runs every 15 seconds, so a heartbeat older than a minute is not a current result.

1. **GPU passthrough:** `OP_VAULT=home-ops yarn nx run pve:verify-gpu` must print PASS for every check. It is operator only: run it from the operator's terminal, not from an agent session.
2. **Storage port guard, fresh and on the right port:** all of these, from VictoriaMetrics, must hold for `host="pve-next"` and `nic="nic1"`:

   - `time() - storage_guard_heartbeat_timestamp_seconds{host="pve-next",nic="nic1"}` is under 60;
   - `storage_guard_state{host="pve-next",nic="nic1",state="ok"}` is 1;
   - `storage_guard_power_saving_unknown{host="pve-next",nic="nic1"}` is 0, and `storage_guard_power_saving_items_on{host="pve-next",nic="nic1"}` is 0.

   A zero count of items on is not enough on its own: the unknown series must also be 0, which means every setting was read back.

3. **Identity:** `storage_guard_state{...,state="identity_mismatch"}` is emitted at 0 as well as 1, so read only the series that is 1. If it is 1, the guard halted. Do not reset on that state alone. The operator, as root on the host, reads the guard's `status` first:

   ```bash
   python3 /usr/local/lib/storage-guard/storage-guard.py --nic "nic1" --bridge vmbr1 status
   ```

   Note the saved `identity.bdf` (the old PCI address), `identity.mac` and the learned ids in that output. Then clear the halt only when all of these hold. Otherwise keep the halt and investigate:

   - the live PCI address of nic1 differs from the saved `identity.bdf`, so the chip has moved: `basename "$(readlink -f "/sys/class/net/nic1/device")"` prints it;
   - the saved `identity.mac` equals nic1's live hardware address: `cat "/sys/class/net/nic1/address"`;
   - a read-only config read of the live address succeeds and is not all ones, as the guard reads it: `head -c 4 "/sys/bus/pci/devices/<live-address>/config" | od -An -tx1` prints four bytes that are not `ff ff ff ff`. A read that fails or returns all ones keeps the halt;
   - the device at the live address answers: `cat "/sys/bus/pci/devices/<live-address>/vendor"` prints `0x8086`, `.../device` prints `0x125c`, and `basename "$(readlink "/sys/bus/pci/devices/<live-address>/driver")"` prints `igc`;
   - the live device sits below the learned parent port that `identity` names.

   Then run the reset:

   ```bash
   python3 /usr/local/lib/storage-guard/storage-guard.py --nic "nic1" --bridge vmbr1 reset --forget-identity
   ```

   After the reset, repeat the storage guard checks in step 2 from VictoriaMetrics. They must all hold again before the host is treated as back to normal.

4. **BIOS version:** both `node_dmi_info` queries above must show the new version, and the `DMI:` line of the next boot must name it.
5. **BMC card:** its remote console must still work, as confirmed before the shutdown.

### Not updated: the onboard network chips

The firmware of pve-next's onboard network chips is not updated by this procedure. No official image exists for the board's Intel I226-V, and no BIOS or chip release names the PCIe drop of the storage port, so an unofficial image would be a guess on a link the storage depends on. The [storage port guard](#13-storage-port-guard-tasksstorage-guardyml) is the fix for the drop.

## Secrets

Read through [`packages/configuration-1password`](../../packages/configuration-1password),
the same as every other host app in this repo, from the 1Password vault `home-ops`. A
secret `item/field` is the field `field` of the item `item`.

**The old host's entries are not reused for pve-next.** `proxmox/ip`, `proxmox/password`,
`proxmox2/ip` and `pve-nas-iso/*` still hold the old host's values, and nothing signs in with them. `resources/k8s`,
`apps/pihole` (Pi-hole 1; Pi-hole 2 is on TrueNAS, not here) and `apps/tailscale` sign in with `pve-next/host` and
`pve-next/password`. pve-next has entries of its own.

**Create these (new):**

| Item                 | Field                 | Value                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pve-next`           | `host`                | The DNS name or DHCP address the deploy connects to. Not an address this automation sets.                                                                                                                                                                                                                                                                                                  |
| `pve-next`           | `password`            | The root password chosen in the installer. Read at run time, handed to `ansible-playbook` in its environment, never logged.                                                                                                                                                                                                                                                                |
| `pve-next`           | `notify-email`        | The one address that backup failures are mailed to. `deploy` stops before it contacts pve-next while it is missing or is not a single address.                                                                                                                                                                                                                                             |
| `pve-next-iso`       | `share`               | The SMB share name of the TrueNAS `isos` dataset.                                                                                                                                                                                                                                                                                                                                          |
| `pve-next-iso`       | `username`            | The TrueNAS SMB account for that share.                                                                                                                                                                                                                                                                                                                                                    |
| `pve-next-iso`       | `password`            | Its password.                                                                                                                                                                                                                                                                                                                                                                              |
| `pve-node-2`         | `hostname`            | The second node's host name, as given in its installer. The play stops on a host with another name.                                                                                                                                                                                                                                                                                        |
| `pve-node-2`         | `host`                | The address the deploy connects to.                                                                                                                                                                                                                                                                                                                                                        |
| `pve-node-2`         | `password`            | Its root password, read like `pve-next`'s.                                                                                                                                                                                                                                                                                                                                                 |
| `pve-expected-nodes` | `PVE_EXPECTED_NODE_2` | Sealed secret, verified in the activation step of [Adding another node](#adding-another-node) (the field is filled from the node's `hostname` and its name is listed in `sealedSecretNames`): the host name of the second node, read by the `PVEExpectedNodeMetricsMissing` and `PVENVMeHealthMetricsMissing` rules and the `pve:expected_node` record through Flux. Not read by this app. |

**Reused as they are (check, do not change):**

| Secret                                                 | Used for                                                                                                                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `truenas/ip`                                           | The TrueNAS server of the ISO share. Optional for [`apps/truenas`](../truenas/README.md), required here. Not `nas/ip`, which can still point at the previous NAS. |
| `pbs/ip`, `pbs/backup-username`, `pbs/backup-password` | The Proxmox Backup Server on TrueNAS and the datastore account (owned by [`resources/pbs`](../../resources/pbs/README.md)).                                       |
| `pbs/fingerprint`                                      | The PBS TLS fingerprint - see [PBS TLS fingerprint](#pbs-tls-fingerprint). Add it to the `pbs` item if it is missing.                                             |
| `nut/monitor-username`, `nut/monitor-password`         | The NUT monitor account, shared with [`pbs`](../../resources/pbs/README.md#nut-ups-monitoring) and [`gaming-pc`](../gaming-pc/README.md#nut-ups-monitoring).      |
| `proxmox-ssh-key/public`                               | The operator's SSH **public** keys, one per line (a single key still works), authorized for root and the admin user. Never read the private field.                |
| `k8s/ip`                                               | The k8s-main VM, for `deploy-metrics` (and the observability tasks). It must be the address k8s-main has once it runs on pve-next.                                |

`yarn nx run pve:deploy` fails fast with `op`'s own "item not found" error if a secret is
missing - it does not silently skip a step.

### Keeping secrets out of logs

- The passwords are read in [`scripts/deploy.ts`](scripts/deploy.ts) and passed to
  `runPlaybook` as `secretVars`, which hands them to `ansible-playbook` in its environment
  rather than in a file. They are not on the `ansible-playbook` command line. The `pvesm` tasks that pass the ISO and PBS passwords run
  with pipelining, and the NUT config is written by the `secret_file` module with pipelining,
  so Ansible does not write those passwords to its temporary files either, which a killed
  deploy would leave behind.
- In `deploy`, `deploy-gpu`, `verify-gpu` and the storage targets the root password goes to Ansible only
  while no operator key logs in to root. `cluster-check` and `cluster-join` always pass `pve-next`'s root
  password, for its API login and `pvecm add`. Ansible then hands it to `ssh` through `sshpass` and a pipe
  (`ansible_ssh_password_mechanism: sshpass`): its default since ansible-core 2.19, ssh's
  askpass helper, keeps the password in a `/dev/shm` segment for each `ssh` command, and a
  deploy ended by `kill -9` leaves that segment until the computer restarts.
- Every task that carries a password (`pvesm add` and `set` with the ISO and PBS passwords,
  the NUT config) has `no_log: true`. A test checks the tasks in `tasks/` that name a password in an expression.
- The tasks that read or send the address in `pve-next/notify-email` have `no_log: true` too. When `pvesh` fails
  there, the play shows its exit code and its error text with every mail address hidden.
- `withOperatorIdentity` hands each play the SSH variables (`ansible_ssh_common_args` and the Ansible
  settings that keep commands and transfers on one connection) for the one operator key that logs in
  to root on its own fresh connection, or the password while no key works yet, so a
  long key list cannot use up the server's `MaxAuthTries` first. Your other agent keys and
  certificates are not offered to root; a key file your ssh configuration names for the host may still
  be tried after the selected key, but it never counts when the deploy picks its key.

## Deploying

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault,
run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```bash
OP_VAULT=home-ops yarn nx run pve:deploy            # set up pve-next, as root
OP_VAULT=home-ops yarn nx run pve:deploy-gpu        # only the GPU passthrough preparation, as root
OP_VAULT=home-ops yarn nx run pve:verify-gpu        # after the reboot it asks for: read-only PASS or FAIL checks
OP_VAULT=home-ops yarn nx run pve:deploy-metrics    # once k8s-main is restored and running
PVE_NODE=pve-node-2 PVE_NODE_RESERVATION=confirmed OP_VAULT=home-ops yarn nx run pve:deploy   # the same, for the second node, once its router reservation is read back
```

<!-- prettier-ignore-start -->
> [!CAUTION]
> **Do not run this from an agent session.** See [AGENTS.md](AGENTS.md). This is a
> manually supervised action, ideally with physical console access on hand, taken
> after this automation has been reviewed - not something to run casually while
> iterating on the playbook.
<!-- prettier-ignore-end -->

`deploy`, `deploy-gpu`, `verify-gpu` and the storage targets need `sshpass` on the machine that
runs them while no operator key logs in to root, for the password login. `deploy-gpu` and
`verify-gpu` leave the network, storage and backup
configuration alone; see [Running the GPU preparation](#running-the-gpu-preparation). `deploy` is
re-runnable: after the first run the admin user `andrew` exists, and a re-run connects as root
with the operator key, without handing the root password to Ansible at all. `deploy-metrics`
and `deploy-observability` connect as `andrew` with your SSH key
(`ssh andrew@<pve-next/host>`). `deploy` is the name of the nx target, not a login.

### Status: what has run

Sources are the `pve-next` host journal in VictoriaLogs, Grafana, and the pull requests
named below. The journal records invocations, not a final Ansible recap, so
"recorded" means the commands ran, not that the play finished clean.

**Recorded runs on the real host**

| What                                                                                                                                                                       | Record                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy`, original 10 stages: version, repositories, time zone, admin SSH and sudo, ISO storage, PBS storage, backup and notification config, GPU prep, NUT and networking | Dec 7, one sequence, in the original play's order, from `pveversion` to the management-network refresh. Root password login, admin key and sudo setup, `nas-iso` and `pbs-nas` storage calls, backup and notification reads, VFIO configuration, `nut-monitor`, `ifreload` and the DHCP and DNS refresh helper all appear |
| `deploy-observability`, `deploy-metrics`                                                                                                                                   | Dec 7 and Dec 10: forwarding markers, then the metrics-only `/health` and metric-server calls                                                                                                                                                                                                                             |
| `deploy-gpu`                                                                                                                                                               | A real Dec 11 run that failed GRUB validation ([PR #1231](https://github.com/andrew-codes/home-ops/pull/1231)), and a later Ansible `update-grub` invocation in the journal                                                                                                                                               |
| `verify-gpu`                                                                                                                                                               | Dec 11, before [PR #1230](https://github.com/andrew-codes/home-ops/pull/1230) merged: 9 of 10 checks passed, idle-D3 was missing                                                                                                                                                                                          |
| `deploy-storage` (storage bridge)                                                                                                                                          | `ifup vmbr1` on Dec 15, then a no-op rerun                                                                                                                                                                                                                                                                                |
| `deploy-guest-observability`                                                                                                                                               | Dec 17: the guest log deploy, then an hour of restored guest journals. No production guest restart is proven                                                                                                                                                                                                              |
| `cluster-check`, `cluster-join`                                                                                                                                            | Not run on the real nodes yet. A lab ran both, and [Going back](#going-back), on disposable machines: two with the real Proxmox VE 9.3.1, corosync and OpenSSH packages, one with Debian's `corosync-qnetd`. The lab stood in for 1Password, the router's answers and the LVM volume group, and ran no guest              |

**Observed results** (what the host showed afterwards, not proof that a deploy step passed)

- Scheduled all-guest snapshot backups to `pbs-nas` started at 9 PM on all 11 retained
  nights, Dec 7 through 17.
- Grafana holds host and NVMe values from Dec 7 and a clean trim on Dec 13.
- The Dec 11 windows-dev VM build and its original guard confirmed real `vfio-pci` binding
  and IOMMU isolation. That is not a later all-pass `verify-gpu` recap.
- `nic1`, the spare port behind `vmbr1`, read 1 Gbit/s.

**No record found**

- The cgroup cleanup for LXC configs.
- Safety after a changed DHCP lease, or on a future network rerun.
- A separate probe-storage transcript, or an all-pass `verify-storage` recap.

**Checked without the host:** the decisions, tasks and syntax.

| What                                                                                                                                                               | How                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version, storage, backup job and metric server tasks, and the no-secret-in-output check                                                                            | `yarn nx run pve:test`, with stand-in `pveversion`, `pvesh` and `pvesm` commands, on localhost                                                                                                                                                                                                                                                                    |
| Version, kernel command line, boot loader, PCI id and `/etc/hosts` and DNS decisions                                                                               | `yarn nx run pve:test`, unit tests of the filters and of `pve-host-network.py`                                                                                                                                                                                                                                                                                    |
| The GPU pre-check and `verify-gpu` checks: the inspect script on a fake sysfs, the group, binding, parameter and reset checks, and the two task files on localhost | `yarn nx run pve:test`, with stand-in `lspci` and `proxmox-boot-tool` commands and a fake sysfs                                                                                                                                                                                                                                                                   |
| The repositories, ssh, gpu-passthrough and network tasks, twice each (the second run changes nothing)                                                              | By hand, in a Debian 13 container with stand-in `lspci`, `proxmox-boot-tool`, `update-grub` and `ifreload`, a dummy `vmbr0`, and the real Proxmox no-subscription repository. The GPU task ran for GRUB (with and without an IOMMU flag) and for systemd-boot, including a card that shares an IOMMU group (it stops before any change) and the post-reboot no-op |
| Syntax of all twelve playbooks                                                                                                                                     | `yarn nx run pve:lint`                                                                                                                                                                                                                                                                                                                                            |

The next full `deploy` is still a manually supervised action, with console access available
as a fallback per [Network rollback](#network-rollback-if-this-goes-wrong). Any reboot it
requires takes down every guest on `pve-next` and is done from the console.

## Nx targets

| Target                               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test`                               | Python unit tests (`python3 -m unittest`): the NVMe health, trim and storage guard scripts, `gpu-inspect.py`, the playbook filters, `pve-host-network.py`, the per-node profiles, the cluster check against stand-in `pvecm`, `pvesh`, `qm` and `pct`, and the task files run against stand-in commands and a fake sysfs (needs `ansible-playbook`); `jest` for the target scripts (`PVE_NODE`); then the `pve` alert rules with `vmalert-tool` in docker. No host contact. |
| `test:ci-part-1` to `test:ci-part-4` | Runs one of four CI parts, selected with `yarn nx run pve:test:ci-part-1` through `:ci-part-4`. Together they run the same tests as `test`. New Python test files must be assigned in `scripts/bin/ci-test-parts.py`.                                                                                                                                                                                                                                                       |
| `lint`                               | `ansible-playbook --syntax-check` against all thirteen playbooks - no host contact, safe to run anytime.                                                                                                                                                                                                                                                                                                                                                                    |
| `deploy`                             | Runs the full playbook against pve-next (or with `PVE_NODE` the node of that 1Password item) over SSH, as root, with the password from 1Password only before an operator key logs in. Not from an agent session - see [AGENTS.md](AGENTS.md).                                                                                                                                                                                                                               |
| `deploy-gpu`                         | Runs only the [GPU passthrough](#7-nvidia-rtx-5080-gpu-passthrough-tasksgpu-passthroughyml) preparation (read-only pre-check, then changes only what differs, never reboots), as root like `deploy`. Not from an agent session.                                                                                                                                                                                                                                             |
| `verify-gpu`                         | After the reboot `deploy-gpu` asks for: read-only `PASS`/`FAIL` checks that the IOMMU, kernel parameters, `vfio-pci` binding, group isolation and reset method are live. Not from an agent session.                                                                                                                                                                                                                                                                         |
| `probe-storage`                      | Read-only: lists every physical port of the selected node (pve-next, or with `PVE_NODE` that node) with its link, speed, address and bridge, so the spare port can be chosen. Not from an agent session - it logs in to the host.                                                                                                                                                                                                                                           |
| `deploy-storage`                     | Adds the [storage bridge](#12-storage-bridge-tasksstorage-bridgeyml) over `PVE_STORAGE_NIC` (no default). Reports only unless `PVE_STORAGE_BRIDGE=apply`; needs no cable. Not from an agent session.                                                                                                                                                                                                                                                                        |
| `verify-storage`                     | Read-only `PASS`/`FAIL` checks of the storage bridge on the selected node (pve-next, or with `PVE_NODE` that node); the link check needs `STORAGE_LINKS_CABLED=confirmed`. Not from an agent session.                                                                                                                                                                                                                                                                       |
| `verify-node-ready`                  | Read-only: the storage checks above on a node other than pve-next, plus the snippet k8s-main boots with and each port's negotiated speed. Needs `PVE_NODE` and `PVE_STORAGE_NIC`. Not from an agent session.                                                                                                                                                                                                                                                                |
| `add-vm-drive`                       | Gives the [new drive](#a-drive-for-vm-disks) of a node other than pve-next its storage for VM disks, `nvme-vm`. Reports only unless `PVE_VM_DRIVE=apply`. Not from an agent session: the storage is an entry both nodes read.                                                                                                                                                                                                                                               |
| `deploy-storage-guard`               | Installs the [storage port guard](#13-storage-port-guard-tasksstorage-guardyml) over `PVE_STORAGE_NIC` (no default) on pve-next only, and nothing else. It refuses a `PVE_NODE` other than pve-next before it reads a host, and a port that is not the Intel I226-V before it writes anything. Ends by printing whether it runs and power saving is off. Not from an agent session.                                                                                         |
| `deploy-metrics`                     | Points the cluster's metric server (pve-next's, or with `PVE_NODE` a node's while it stands alone) at VictoriaMetrics on k8s-main, as the admin user `andrew` with your SSH key. Run it after k8s-main is up.                                                                                                                                                                                                                                                               |
| `deploy-observability`               | Runs only the [observability](#10-observability-tasksobservabilityyml-taskslogsyml) tasks against pve-next, or with `PVE_NODE` that node, as the admin user `andrew` with your SSH key. Run it after k8s-main is up. Not from an agent session.                                                                                                                                                                                                                             |
| `deploy-guest-observability`         | Runs only the log forwarding against the [Proxmox guests](#proxmox-guests) this repo manages. Not from an agent session.                                                                                                                                                                                                                                                                                                                                                    |
| `cluster-check`                      | Read-only: refuses, naming every reason, unless `pve-next` and the second node can form the [cluster](#checking-the-cluster). Not from an agent session - it logs in to both nodes, the PBS VM, the router and 1Password.                                                                                                                                                                                                                                                   |
| `cluster-join`                       | The same checks, then [forms the cluster](#joining-the-cluster) with the PBS VM as the third vote. Run again, it finishes a join that was interrupted, or changes nothing. Not from an agent session.                                                                                                                                                                                                                                                                       |

`deploy` is deliberately excluded from `yarn deploy/all` in the root `package.json`,
alongside `andrew-mbp`, `dorri-mbp` and `gaming-pc` - see
[Deploy exclusions](../../README.md#deploy-exclusions). This host is on the list
because it is a one-at-a-time, manually supervised action with real lockout risk, not a
fleet deploy target.

There is no `provision` target - pve-next is the physical machine everything else is
provisioned onto, not something provisioned itself by Terraform.

## Upgrading Proxmox

A runbook for later use - **this task does not run any of this.** Nothing is held with
`apt-mark`, so Proxmox VE updates normally.
In the [cluster](#joining-the-cluster), upgrade one node at a time. Go on to the other one only when
`pvecm status` shows 3 of 3 votes again.

1. **Check the current version.**
   ```bash
   pveversion
   ```
2. **Back up first.** Every VM and container should have a current backup (the daily
   `daily-pbs` job writes to the `pbs-nas` storage, or take a manual one) before upgrading.
3. **Confirm the repository configuration** - `yarn nx run pve:deploy` leaves the enterprise
   sources disabled and `pve-no-subscription` enabled:
   ```bash
   grep -H '^Enabled' /etc/apt/sources.list.d/*.sources   # enterprise files: Enabled: no
   cat /etc/apt/sources.list.d/proxmox.sources            # pve-no-subscription present
   ```
4. **Update and upgrade** within the 9.x series:
   ```bash
   apt update
   apt full-upgrade
   ```
   A move to a new major release follows Proxmox's own upgrade guide, and the series in
   [`vars/pve-next.yml`](src/deploy/vars/pve-next.yml) and the tasks need checking against it.
5. **Reboot** if the upgrade installed a new kernel.
6. **Re-verify everything this automation configured survived the upgrade:**
   ```bash
   pveversion                                           # confirm the new version
   pvesm status                                         # nas-iso and pbs-nas still registered
   pvesh get /cluster/backup                            # daily-pbs still there
   cat /proc/cmdline | grep -o 'vfio-pci.disable_idle_d3=1'   # kernel parameter survived
   lspci -nnk -d 10de: | grep 'Kernel driver'           # both functions on vfio-pci, not nouveau/nvidia
   ip -br addr show                                     # bridge address from DHCP
   getent hosts "$(hostname)"                           # the node name resolves to it
   ```
   A new kernel can rename the NIC under the bridge and cut the host off. Proxmox's
   `pve-network-interface-pinning generate` pins the names; run it once from the console.
7. **Re-run `yarn nx run pve:deploy`** if anything drifted - every step is idempotent, so it
   only touches what changed.
