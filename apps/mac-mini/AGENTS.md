This project sets up the dedicated Mac mini that runs Infinitary work. It runs no self-hosted macOS runners. Read [README.md](README.md) before changing anything here.

# Never Run `deploy` Or `verify` Without The Captain's Say

`yarn nx run mac-mini:deploy` (and `scripts/deploy.sh`, which it runs) installs software and changes system settings, sudo and SSH on a real Mac that others reach. `verify` logs in to it. Validate with `yarn nx run mac-mini:test` and `yarn nx run mac-mini:lint`, which contact no Mac. A deploy of a Careful change runs once, after its review, as the task's proof.

A crew never runs these targets directly. On firstmate it can run the reviewed jobs `mac-mini:deploy-crew-tools` and `mac-mini:verify`, each only with the captain's approval of a request that names the job ([Home Ops jobs](../../scripts/bin/home-ops-jobs.md)). No other part of the deploy is a job.

# The Admin Password Stays Out Of Command Lines, Files And Output

The app's Secrets starts `scripts/deploy.sh` in the checkout's top folder (it runs a copy of the script from elsewhere, so the script finds the checkout from its working directory) with the password in `MAC_RUNNER_PASSWORD` (1Password is not a source). The script takes it out of its environment and hands it to the deploy on standard input before anything else starts, so no environment of yarn, Node, op, ssh or Ansible holds it; started through Nx it refuses a password, because Nx keeps one in every task's environment. `runPlaybook` (`scripts/playbook.ts`) gives it to ansible-playbook on descriptor 3, tagged `!unsafe`. On Linux that descriptor must stay a socket: another program of the account can open a pipe, named or not, and read it first. It is sudo's password until the sudoers file exists, and `softwareupdate`'s on stdin. Automatic login's writer (`files/kcpassword.pl`) gets it on standard input too, so no exception remains. Keep `no_log: true` and `ansible_pipelining: true` on every task that touches it, never make such a task `async` (Ansible then stages the arguments in a file), and never print it. The one file it is written to is automatic login's `/etc/kcpassword`, by `files/kcpassword.pl` alone: root-owned, mode 600, replaced by a new file rather than written in place, and obfuscated, not encrypted. `scripts/__tests__/entry.test.ts`, `playbook.test.ts` and `canary.test.ts` (the whole deploy, to a stand-in sudo) fail if a process below the entry holds it in its arguments or environment, and `update-password.test.ts` fails if it reaches an argument, a log or a temporary file of the update task. Only deploy's own stdin may carry it: an interrupted run is finished from `macos_update_state`, without the password.

# Only The Admin Account Signs In, Uses SSH Or Shares The Screen

The deploy removes the CI accounts `backroom-ci` and `c4-ci` (`tasks/cleanup.yml`) and never adds an account. Automatic login names only the admin account (`auto_login_user`). The deploy writes its password to `/etc/kcpassword` (`files/kcpassword.pl`, root-owned, mode 600, XOR-obfuscated with macOS's published key, so it hides the password only from a casual read), so the admin password is the one secret a deploy keeps on the Mac. `files/restrict-access-group.sh` sets the SSH and Screen Sharing access lists to the admin account alone (names and UUIDs both), `scripts/__tests__/access-group.test.ts` runs it against a stand-in directory that records every step, and `verify.yml` reads the lists with the same rule (`tasks/interpret-group.yml`).

# Deploy Joins The Tailnet, Never Infinitary

Infinitary comes from devtools' cask, and joining it to a first mate is the captain's click in Settings. The deploy joins the Mac to the tailnet as `mac-mini` (`tasks/tailscale.yml`): the auth key is read from 1Password only while the Mac is not joined, and reaches `tailscale up` on standard input, never a command line. `tasks/legacy-names.yml` moves what earlier deploys wrote under `mac-runner` to the new names and removes the old sudoers and SSH files only once the new ones exist. The passwordless sudoers file stays: no CI code runs on this Mac.

# Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this project.
Do not repeat what the codebase already shows; point to the authoritative file or command instead.
Prefer rewriting or pruning existing entries over appending new ones.
When updating this file, preserve this bar for all agents and keep entries concise.
