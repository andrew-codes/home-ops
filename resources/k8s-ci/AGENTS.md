This project defines the CI cluster VM `k8s-ci`. Read [README.md](README.md) before changing anything here.

# Never Run `provision`, `deploy`, `verify` Or `destroy` From An Agent Session

They change or reach live machines. The operator runs them from the MacBook Pro. Validate with `lint`, `test` and `test/cluster`, which reach no host.

# Shared Values

`network` in `scripts/vm.ts` must match the CI network in `apps/unifi`. `vmId` must match `backup_exclude_vmids` in `apps/pve/src/deploy/vars/pve-next.yml`; a test compares them.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
