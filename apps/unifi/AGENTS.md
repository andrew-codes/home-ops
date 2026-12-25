This project creates the storage VLAN on the UDM and assigns the storage ports, and builds the CI network (VLAN 50), each with its zone and firewall policies, and reserves the DHCP addresses of the two Proxmox VE nodes. Read [README.md](README.md) before changing anything here.

# Never Run `unifi:storage-apply`, `unifi:ci-apply` Or `unifi:node-address-apply` From An Agent Session

They write to the live UDM with the captain's login, and a wrong port assignment or firewall policy can cut a link or open a network to traffic it must not reach; a wrong reservation can move a hypervisor off the address its cluster recorded. The captain runs them. Even `probe`, `storage-plan`, `storage-verify` and the `ci-*` read modes log in to the UDM, so leave those to the captain too. Validate with the tests only:

```bash
yarn nx run unifi:test
yarn nx run unifi-client:test
```

# The Cable Gate Is A Hard Rule

Every step that needs a cable in a port is paused until `STORAGE_LINKS_CABLED=confirmed` and the port's link is up. Do not add a way around it, a default for `ports.json` or a guessed switch MAC. `ports.json` names only ports the captain has read from `unifi:probe` output.

# A Node Is Found By Its Name, Never By Its Address

`node-address-apply` reserves an address for the client named like the node's 1Password `hostname`, and refuses when another client holds or uses that address. Never write the reservation of a client found only by an address, and never write a node's name or address in the repository: they come from the `pve-next` and `pve-node-2` items.

# The Controller Replaces `port_overrides` Whole

Never write a list built from scratch. Read the switch again, change only the listed ports' entries and send the rest back unchanged (`applyPortSteps`).

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
