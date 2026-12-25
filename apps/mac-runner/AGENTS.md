This project sets up the dedicated Mac mini that runs backroom's CI and, later, Infinitary work. Read [README.md](README.md) before changing anything here.

# Never Run `deploy` Or `verify` Without The Captain's Say

`yarn nx run mac-runner:deploy` (and `scripts/deploy.sh`, which it runs) installs software and changes system settings, sudo and SSH on a real Mac that others reach. `verify` logs in to it. Validate with `yarn nx run mac-runner:test` and `yarn nx run mac-runner:lint`, which contact no Mac. A deploy of a Careful change runs once, after its review, as the task's proof.

# The Admin Password Stays Out Of Command Lines, Files And Output

The app's Secrets starts `scripts/deploy.sh` in the checkout's top folder (it runs a copy of the script from elsewhere, so the script finds the checkout from its working directory) with the password in `MAC_RUNNER_PASSWORD` (1Password is not a source). The script takes it out of its environment and hands it to the deploy on standard input before anything else starts, so no environment of yarn, Node, op, ssh or Ansible holds it; started through Nx it refuses a password, because Nx keeps one in every task's environment. `runPlaybook` (`scripts/playbook.ts`) gives it to ansible-playbook on a pipe that it reads as an extra-vars file, tagged `!unsafe`. It is sudo's password until the sudoers file exists, and `softwareupdate`'s on stdin. Keep `no_log: true` and `ansible_pipelining: true` on every task that touches it, never make such a task `async` (Ansible then stages the arguments in a file), and never write it to a file or print it. `scripts/__tests__/entry.test.ts`, `playbook.test.ts` and `canary.test.ts` (the whole deploy, to a stand-in sudo) fail if a process below the entry holds it in its arguments or environment, and `update-password.test.ts` fails if it reaches an argument, a log or a temporary file of the update task. Only deploy's own stdin may carry it: an interrupted run is finished from `macos_update_state`, without the password.

# The CI User Is Not An Administrator And Cannot Read The Admin's Home

`backroom-ci` is a standard user with a random password nobody keeps. `verify.yml` checks that it is outside the admin group and cannot read the admin's SSH keys, keychains or documents. Do not add it to a group that grants sudo, SSH or Screen Sharing. `files/restrict-access-group.sh` sets both access lists (admin first, then everyone else out, names and UUIDs both) and `scripts/__tests__/access-group.test.ts` runs it against a stand-in directory that records every step; `verify.yml` reads the lists with the same rule (`tasks/interpret-group.yml`).

# Deploy Never Joins Infinitary Or Starts The Runner

Infinitary comes from devtools' cask, and joining is the captain's click in Settings. The runner is only unpacked; BACK-22 registers it for each job and BACK-23 removes the sudoers file.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
