This project defines the `firstmate` development VM on `pve-next` (Ubuntu 24.04, XFCE, Infinitary) and its guest setup. Read [README.md](README.md) before changing anything here.

# Never Run `provision`, `resize-disk`, `deploy` Or `verify` From An Agent Session

`yarn nx run firstmate-vm:provision` writes a snippet to `pve-next`, runs `terraform apply` against it and creates a VM with a 1 TiB (thin) disk. `resize-disk` grows the disk of the VM that exists, which cannot be undone. `deploy` installs packages as root on a machine that holds the captain's day-to-day work, and `verify` logs in to it. The captain runs all four, and `yarn nx run firstmate-vm:plan` is the only target that reads Proxmox without changing it. Validate with `yarn nx run firstmate-vm:lint` and `yarn nx run firstmate-vm:test`, which make no host contact. If `nx` hangs in a worktree, run the commands those targets wrap (`yarn jest`, `python3 tests/run_in_parallel.py`, `bash scripts/test-terraform.sh`, `bash scripts/test-rules.sh` (needs Docker), `ansible-playbook --syntax-check`, `terraform fmt -check`).

`kernel-limits` changes that machine as root too, but it sets one kernel limit and restarts nothing. Run it only from Andrew's MacBook Pro, and only after the captain says yes to that run. Then read the result back ([README.md](README.md#inotify-limit-for-container-tests)).

`infinitary-computers` is the same kind of run: it installs one timer and its script as root and restarts nothing. Run it only from Andrew's MacBook Pro, and only after the captain says yes to that run. Then confirm with `gcx` that each connected computer reports ([README.md](README.md#infinitary-computers-in-grafana)).

# The Admin Password Stays Out Of Terraform, The Snippet And Command Lines

Only `scripts/deploy.ts` reads `firstmate-vm/password`. It reaches the guest through `runPlaybook`'s `secretVars` (in ansible-playbook's environment rather than a file), is hashed on the guest from stdin, and only the hash is stored. Keep `no_log: true` and `ansible_pipelining: true` on every task that touches it or its hash (without pipelining Ansible writes them to temporary files that a killed run leaves behind), keep it out of `scripts/settings.ts`, out of Terraform variables and out of `templates/cloud-init-user.yaml.j2` (that snippet is world-readable on `pve-next`). `scripts/__tests__/scripts.test.ts`, `tests/test_deploy.py` and `tests/test_admin_password.py` fail if any of that changes.

# The Keyring Password Is Not The Admin Password

`firstmate-vm/keyring-password` is the Default keyring's own password. Unlike `firstmate-vm/password`, it does reach the Proxmox host: only `scripts/provision.ts` reads it, hands it to `pve-prepare.yml` in `secretVars`, and that writes a root-only file the VM's `args` names with the pipelined `secret_file` module (`copy` and `template` leave a copy in Ansible's temporary files, which a killed run keeps). Keep it out of `scripts/settings.ts`, Terraform variables, the snippet and command lines, and keep `no_log: true`. Never run `unlock-keyring` against the real keyring ([README](README.md#the-keyring-opens-by-itself)).

# The TrueNAS Login For The Home Assistant Share Stays Out Of Terraform, The Snippet And Command Lines

`scripts/deploy.ts` reads `firstmate-vm/truenas-username` and `firstmate-vm/truenas` (both optional) and hands them over only in `runPlaybook`'s `secretVars`. `tasks/home-assistant-config.yml` writes them to a root-only credentials file with `no_log: true` through the pipelined `secret_file` module, never `copy` or `template`; never put them in `/etc/fstab`, a command line, Terraform or the snippet, and never unmount or remount a mounted share from deploy. `tests/test_home_assistant_mount.py` and `tests/test_deploy.py` fail if any of that changes.

# The Grafana Token Goes Only To The Keyring And Its Own Grafana

`scripts/deploy.ts` reads `firstmate-vm/grafana-token` (optional) and hands it over only in `secretVars`; `tasks/gcx.yml` pipes it into the Default keyring with `no_log: true` and `ansible_pipelining: true`, so no temporary file on the computer that runs the deploy holds it. The launcher `templates/gcx.j2` gives it to gcx only for its own Grafana: keep its pass-through for `login`, `signup`, `--context`, `--config` and the caller's own `GRAFANA_*`, `GCX_CONTEXT` or `GCX_CONFIG`, and never let it unlock a keyring. `tests/test_gcx.py` (Docker) fails if any of that changes.

# The Memory Budget Is Checked Against The Live Host

`src/provision/pve-prepare.yml` adds up the configured maximum of every running guest and refuses to go on when this VM does not fit. Do not raise `memoryMiB` in `scripts/vm.ts` without redoing the sums in the README, and change `pve-prepare.yml`'s defaults and the test that compares them in the same commit. Do not touch k8s-main, windows-dev or their Terraform state from this project.

# Deploy Never Restarts LightDM Or Re-Runs `infinitary start-at-boot` On A Set-Up Guest

`tasks/autologin-boot.yml` writes the console auto-login drop-in for the next boot only; restarting LightDM would end the admin's session and the crew running in it. `infinitary start-at-boot` restarts a running service (the first mate and every crewmate), so it runs only when the user unit is missing or its `default.target.wants` entry is not a symlink to that same unit file (a missing, plain, hard, dangling or wrong-target entry all trigger it). `tests/test_deploy.py` pins both.

# Never Start `infinitary-update.service` From Deploy Or An Agent Session

It updates and restarts the running Infinitary, and the crew with it. `tasks/infinitary-update.yml` only enables its timer, and `tests/test_deploy.py` pins that. The update belongs to the app: `files/infinitary-update` asks for it and reports, so do not add a download, an install, a service stop or a root right to it. Test it in a disposable container (README, [Nightly update](README.md#nightly-update)).

# devtools Is On By Default

`devtools_enabled` in `src/deployment/vars/main.yml` is `true`; `--devtools=false` skips it for one run. `devtools_tools` mirrors step 8 of devtools' `setup/linux.sh`, so change them together.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
