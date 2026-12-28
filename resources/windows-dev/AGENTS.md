This project defines the `windows-dev` VM on `pve-next` and the Windows guest setup. Read [README.md](README.md) before changing anything here.

# Never Run `provision`, `finish-install` Or Any `deploy` Target From An Agent Session

`yarn nx run windows-dev:provision` creates mappings on the Proxmox cluster, writes an ISO to `pve-next` and runs `terraform apply` against it, and starts a 400 GiB Windows install. It needs the host prepared by `yarn nx run pve:deploy-gpu` (or `pve:deploy`; never run from an agent session either, see [apps/pve/AGENTS.md](../../apps/pve/AGENTS.md)) and a reboot. Validate with `yarn nx run windows-dev:lint` and `yarn nx run windows-dev:test`, which make no host contact.

This is about running a target directly. A `windows-dev` target that is an entry of the [reviewed job list](../../scripts/bin/home-ops-jobs.md) runs on firstmate as that job, with the captain's approval of a request that names it. `provision` and `finish-install` are never jobs: they change `pve-next`.

# The Windows Password Stays Out Of Terraform And Logs

It reaches two places, each through `runPlaybook`'s `secretVars`, which ansible-playbook gets in its environment rather than from a file: the autounattend ISO, and the guest's autologon LSA secret (`src/deployment/tasks/infinitary.yml`). The answer file is written by the pipelined `secret_file` module, never `copy` or `template`, which leave it in Ansible's temporary files. Keep `no_log: true` on every task that handles it, the answer file, the Tailscale auth key or the crew's commit-signing key, and keep the Windows credentials out of the `terraform.apply` variables. `tests/test_pve_prepare.py`, `tests/test_infinitary.py`, `tests/test_tailscale.py`, `tests/test_crew_signing.py` and `scripts/__tests__` fail if this changes.

# The Card Is Discovered, Never Hardcoded

`src/provision/files/gpu-functions.py` reads the NVIDIA ids from sysfs at run time, as `apps/pve` does. Do not write a PCI address or id into the playbook or `provision.tf`, and never make the play change an existing PCI mapping.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
