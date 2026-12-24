This project configures `pve-next`, the physical Proxmox VE 9.3 hypervisor - the machine every VM and container in the home lab runs on once it replaces the old host - and, with `PVE_NODE` set (`nx run pve:deploy`, `deploy-observability`, `deploy-metrics`), any other Proxmox VE 9.x node, and forms the cluster of the two (`cluster-check`, `cluster-join`). Read [README.md](README.md) before changing anything here.

# Never Run `nx run pve:deploy` From An Agent Session

The same holds with `PVE_NODE` set: a node's deploy rewrites that node's network, SSH daemon and root key file.

This is not a lab machine with a snapshot to roll back to - it is the host underneath everything else. `nx run pve:deploy` rewrites `/etc/network/interfaces`, `/etc/hosts` and `/etc/resolv.conf` and reloads networking with `ifreload`, which can cut SSH access to `pve-next` (and therefore to every VM/LXC behind it) if the bridge name is wrong. It also edits the kernel command line (GRUB or systemd-boot) and initramfs for IOMMU/vfio, which only take effect after a reboot - a reboot this playbook never performs itself. `nx run pve:deploy-gpu` edits those same boot files and is just as off limits; `nx run pve:verify-gpu` only reads, but it still logs in to the host. The same goes for `deploy-storage` (it brings up `vmbr1`) and `deploy-storage-guard` (it installs a root timer that removes and rescans the storage port's PCIe device on the host everything runs on), and `probe-storage` and `verify-storage` read but log in too. The spare port of the storage bridge is never guessed: `PVE_STORAGE_NIC` has no default.

Only run this deliberately, with physical console or IPMI/iDRAC access available as a fallback (see the README's rollback procedure). Validate with non-mutating commands only:

```bash
nx run pve:lint                                # ansible-playbook --syntax-check, no host contact
ansible-playbook --syntax-check src/deploy/index.yml
```

`pve` is excluded from `yarn deploy/all` in the root `package.json` for the same reason `andrew-mbp`, `dorri-mbp` and `gaming-pc` are - this is a one-at-a-time, manually supervised deploy, not a fleet target.

# Never Run `nx run pve:cluster-check` Or `pve:cluster-join` From An Agent Session

`cluster-join` runs `pvecm create` on `pve-next`, which restarts its cluster services, and replaces the new node's `/etc/pve` with the cluster's: it is the one step of the pair that is hard to undo. `cluster-check` only reads, but it logs in to both nodes, the router and 1Password. The captain supervises both, with `PVE_NODE` naming the new node's 1Password item, and `unifi:node-address-apply` before them. The PBS preparation (`PBS_QDEVICE=1 nx run pbs:deploy`, with `PBS_ENABLE_NUT=1` when UPS monitoring is on) is a home-ops command that the crew runs on Andrew's MacBook Pro after the captain's exact approval; the join takes that setup grant away from the PBS VM itself after every run (`cluster-revoke.yml`, with the PBS login and its saved host key). Every connection of the cluster commands, and the PBS preparation, is pinned to a host key the captain saved in 1Password (`ssh-host-key` of `pve-next`, the new node and `pbs`), and the router read to the certificate fingerprint saved as `unifi/tls-fingerprint`; never read a key or a fingerprint from the network to trust it. The join is one preflight and one sequence driven by the nodes' own state: add no resume flag or success record. `pvecm create` never runs on a node that has a `corosync.conf`, and a join never starts on a node that holds a guest: those two refusals live in `filter_plugins/pve_cluster.py` and `tasks/cluster-create.yml`, so a change there is a change to a rule that must hold in every case. HA stays off: add no `ha-manager` resource. The README's [Forming the cluster](README.md#forming-the-cluster) has the order, what changes and the rollback.

# Settings Only pve-next Has Live In `vars/nodes/pve-next.yml`

The GPU and the datacenter objects (`nas-iso`, `pbs-nas`, `daily-pbs`, the failure mail target and matcher) are switched by `pve_node_*` variables, on in `src/deploy/vars/nodes/pve-next.yml` and off in `member.yml`. A new pve-next-only step in `index.yml` gets a switch there and a `when:` on its import, never a node name in a task. The storage bridge, its port guard and the GPU targets are separate targets that refuse a `PVE_NODE` other than `pve-next` (`requirePveNext` in `scripts/node.ts`). A node's `deploy` never writes a fixed address: its router reservation must exist before the first deploy, because the first reload moves the bridge from the installer's fixed address to DHCP. A join replaces the joining node's datacenter objects with the cluster's, so a node must not create its own copies. Never write a node's name, address or password in the repository: they come from its 1Password item (`scripts/node.ts`). `tests/test_pve_nodes.py` pins what `pve-next` resolves and lists; a change that moves it is a change to `pve-next`'s deploy.

# The GPU PCI Ids Are Discovered, Never Hardcoded

`tasks/gpu-passthrough.yml` enumerates NVIDIA vendor:device ids via `lspci -nn -d 10de:` at apply time and writes them into `/etc/modprobe.d/vfio-pci-nvidia.conf`. Do not hardcode a PCI id here - it belongs to one specific machine's hardware and would silently do nothing (or bind the wrong device) on any other host.

# IOMMU Grouping Is Reported, Not Guaranteed

Whether the RTX 5080 and its audio function land in an IOMMU group of their own (required to pass the card to a VM) is a motherboard/PCIe-topology property this playbook cannot control. `tasks/gpu-passthrough.yml` reports the groups it finds and stops before changing anything when the card shares one with a non-bridge device; checking isolation after the required reboot is `nx run pve:verify-gpu`, and applying the ACS-override workaround if needed is a documented manual step - do not "fix" this by writing IOMMU group assumptions into the playbook. It also never adds `iommu=pt` or a `hostpci` line.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
