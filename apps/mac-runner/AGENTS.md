This project sets up the dedicated Mac mini that runs backroom's CI and, later, Infinitary work. Read [README.md](README.md) before changing anything here.

# Never Run `deploy` Or `verify` Without The Captain's Say

`nx run mac-runner:deploy` installs software and changes system settings, sudo and SSH on a real Mac that others reach. `verify` logs in to it. Validate with `nx run mac-runner:test` and `nx run mac-runner:lint`, which contact no Mac. A deploy of a Careful change runs once, after its review, as the task's proof.

# The Admin Password Stays Out Of Command Lines, Files And Output

The deploy reads `MAC_RUNNER_PASSWORD` (the app's Secrets hands it over; 1Password is not a source), takes it out of its own environment as it reads it (`takePassword`), so op, ssh and the key tools never inherit it, and passes it only in `runPlaybook`'s `secretVars`, which no program ansible-playbook starts inherits (`@ha/ansible`'s vars plugin). It is sudo's password until the sudoers file exists, and `softwareupdate`'s on stdin. Keep `no_log: true` and `ansible_pipelining: true` on every task that touches it, never make such a task `async` (Ansible then stages the arguments in a file), and never write it to a file or print it. `scripts/__tests__/scripts.test.ts` fails if it reaches the play's plain variables or `verify`, and `scripts/__tests__/update-password.test.ts` runs the update task with a canary password and fails if it reaches an argument, a log or a temporary file. Only deploy's own stdin may carry it: an interrupted run is finished from `macos_update_marker`, without the password.

# The CI User Is Not An Administrator And Cannot Read The Admin's Home

`backroom-ci` is a standard user with a random password nobody keeps. `verify.yml` checks that it is outside the admin group and cannot read the admin's SSH keys, keychains or documents. Do not add it to a group that grants sudo, SSH or Screen Sharing. `files/restrict-access-group.sh` sets both access lists (admin first, then everyone else out, names and UUIDs both) and `scripts/__tests__/access-group.test.ts` runs it against a stand-in directory that records every step; `verify.yml` reads the lists with the same rule (`tasks/interpret-group.yml`).

# Deploy Never Joins Infinitary Or Starts The Runner

Infinitary comes from devtools' cask, and joining is the captain's click in Settings. The runner is only unpacked; BACK-22 registers it for each job and BACK-23 removes the sudoers file.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
