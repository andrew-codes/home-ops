This project defines the CI cluster VM `k8s-ci`. Read [README.md](README.md) before changing anything here.

# Building And Running Are Separate Work

To change this project, validate with `lint`, `test` and `test/cluster`, which reach no host. `provision`, `deploy` and `verify` reach live machines: run them only when your work is to bring up or operate this cluster, only from the MacBook Pro, and follow the [README run order](README.md#run-order). `destroy` deletes the cluster's data, so get the operator's approval first. `pve:deploy` stays with the operator ([apps/pve](../../apps/pve/AGENTS.md)).

# Shared Values

`network` in `scripts/vm.ts` must match the CI network in `apps/unifi`. `vmId` must be in the `backup_exclude_vmids` list of `apps/pve/src/deploy/vars/pve-next.yml`; a test compares them.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
