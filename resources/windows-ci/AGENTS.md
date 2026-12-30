This project defines the Windows CI VM `windows-ci`. Read [README.md](README.md) before changing anything here.

# Building And Running Are Separate Work

To change this project, validate with `lint` and `test`, which reach no host. `provision`, `deploy`, `deploy-reset`, `probe`, `verify` and `refresh` reach live machines: run them only when your work is to bring up or operate this VM, and follow the [README run order](README.md#run-order). A crew runs them only as [jobs on firstmate](../../scripts/bin/home-ops-jobs.md#windows-ci), never `provision` or `refresh`; the commands in the run order are for the operator's MacBook Pro. `destroy` deletes the VM and its clean snapshot, so get the operator's approval first. `pve:deploy` stays with the operator ([apps/pve](../../apps/pve/AGENTS.md)).

# A Job Runs Here

Code from a repository runs on this VM. Do not add Tailscale, remote desktop, crew tools or any credential to it. Blocking home addresses belongs to the [CI network](../../apps/unifi/README.md#ci-network): add no Windows firewall rule for them, so that `probe` tests that network itself.

# The Rollback Rule

Windows gets a runner configuration only when the last thing done to its disk was the rollback to the clean snapshot. Never add a step to `src/reset/files/reset.py` that resumes a cycle; [`rule_test.py`](src/reset/__tests__/rule_test.py) checks the rule at every place the service can be interrupted.

# Shared Values

`network` in `scripts/vm.ts` must be on the CI network in `apps/unifi`. `vmId` must be in `backup_exclude_vmids` in `apps/pve/src/deploy/vars/pve-next.yml`; a test compares them. `src/reset` sends `src/deployment/files/guest.ps1` into the VM too, and its probe turns into a verdict in `infrastructure/base/arc/probe.py`. `resources/windows-dev` shares its install media tasks, answer file and Git task with this project, so test both after a change to them.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
