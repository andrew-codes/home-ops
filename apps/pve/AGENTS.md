This project configures `pve-next`, the physical Proxmox VE 9.3 hypervisor - the machine every VM and container in the home lab runs on once it replaces the old host. Read [README.md](README.md) before changing anything here.

# Never Run `nx run pve:deploy` From An Agent Session

This is not a lab machine with a snapshot to roll back to - it is the host underneath everything else. `nx run pve:deploy` rewrites `/etc/network/interfaces`, `/etc/hosts` and `/etc/resolv.conf` and reloads networking with `ifreload`, which can cut SSH access to `pve-next` (and therefore to every VM/LXC behind it) if the bridge name is wrong. It also edits the kernel command line (GRUB or systemd-boot) and initramfs for IOMMU/vfio, which only take effect after a reboot - a reboot this playbook never performs itself. `nx run pve:deploy-gpu` edits those same boot files and is just as off limits; `nx run pve:verify-gpu` only reads, but it still logs in to the host. The same goes for `deploy-storage` (it brings up `vmbr1`) and `deploy-storage-guard` (it installs a root timer that removes and rescans the storage port's PCIe device on the host everything runs on), and `probe-storage` and `verify-storage` read but log in too. The spare port of the storage bridge is never guessed: `PVE_STORAGE_NIC` has no default.

Only run this deliberately, with physical console or IPMI/iDRAC access available as a fallback (see the README's rollback procedure). Validate with non-mutating commands only:

```bash
nx run pve:lint                                # ansible-playbook --syntax-check, no host contact
ansible-playbook --syntax-check src/deploy/index.yml
```

`pve` is excluded from `yarn deploy/all` in the root `package.json` for the same reason `andrew-mbp`, `dorri-mbp` and `gaming-pc` are - this is a one-at-a-time, manually supervised deploy, not a fleet target.

# The GPU PCI Ids Are Discovered, Never Hardcoded

`tasks/gpu-passthrough.yml` enumerates NVIDIA vendor:device ids via `lspci -nn -d 10de:` at apply time and writes them into `/etc/modprobe.d/vfio-pci-nvidia.conf`. Do not hardcode a PCI id here - it belongs to one specific machine's hardware and would silently do nothing (or bind the wrong device) on any other host.

# IOMMU Grouping Is Reported, Not Guaranteed

Whether the RTX 5080 and its audio function land in an IOMMU group of their own (required to pass the card to a VM) is a motherboard/PCIe-topology property this playbook cannot control. `tasks/gpu-passthrough.yml` reports the groups it finds and stops before changing anything when the card shares one with a non-bridge device; checking isolation after the required reboot is `nx run pve:verify-gpu`, and applying the ACS-override workaround if needed is a documented manual step - do not "fix" this by writing IOMMU group assumptions into the playbook. It also never adds `iommu=pt` or a `hostpci` line.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
