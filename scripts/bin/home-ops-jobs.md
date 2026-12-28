# Home Ops jobs from a phone

[`with-home-ops-secrets`](with-home-ops-secrets) runs one job of the reviewed list,
[`home-ops-jobs.json`](home-ops-jobs.json), with the Home Ops service account token. The run is
approved once in Infinitary Secrets, from a phone, so no 1Password prompt waits on Andrew's
MacBook Pro. It does not fall back to the 1Password app.

A crew runs these jobs on firstmate (the Linux guest [`resources/firstmate-vm`](../../resources/firstmate-vm/README.md)
builds), and no crew command runs on Andrew's MacBook Pro. A crew's request comes from a task on firstmate,
names the job and needs Andrew's `Allow for this task`.

## What runs on firstmate

On Linux the launcher runs only an entry marked `"firstmate": true`. No entry that can change one of these
is marked, and Andrew runs those himself in Terminal on the MacBook Pro:

- `pve-next` and settings both Proxmox nodes share
- firstmate's own machine
- the router and switches
- TrueNAS deploys and upgrades
- firstmate's backups, including deleting or restoring backups

`pbs:deploy` is in the last group. It sets the backup server's prune, garbage collection and verify
schedules, and that server holds firstmate's backups: the `daily-pbs` job in
[`pve-next.yml`](../../apps/pve/src/deploy/vars/pve-next.yml) sends every guest but the two it excludes there.
It also needs `sshpass`, which firstmate does not have.

On firstmate, one job that changes something runs at a time, and another one stops with `BUSY`. The job itself
holds that lock, so it lasts until the job ends, also when the processes that started it are killed. A job that
changes something does not start if it could still be running at 11:00 PM in New York, when the
[nightly Infinitary update](../../resources/firstmate-vm/README.md) restarts the app, nor during that hour
(`UPDATE_WINDOW`). The time is checked as the job starts, after its keys are loaded.

## Run a job

Start it through Infinitary Secrets with `home-ops-1password-token` mapped to
`OP_SERVICE_ACCOUNT_TOKEN`. Approve with `Allow for this task`, never `Always allowed`.

```sh
scripts/bin/with-home-ops-secrets --revision <full-commit-id> \
  --receipt <absolute-new-receipt-path> [--job <job>] [--input <value>] [--output <absolute-new-output-path>]
```

`--job` defaults to `pihole:phone-status`. The worktree must be clean at `--revision`, with no root
`.env`, `.env.local` or `.local.env` file, and none may be added during a run, since Nx reads them at
startup. A reviewed, unmerged commit can be run by passing its full revision.

The command takes no program as an argument. The launcher finds what it runs at fixed locations,
never on `PATH`, and refuses one that others can write or that leads elsewhere.
[The Pi-hole README](../../apps/pihole/README.md#phone-approved-service-status) lists them and how to
put Node 26.15.1 in place. A job that needs more than macOS ships names it in `tools`:

| Program                                               | macOS                                  | Linux (firstmate)    |
| ----------------------------------------------------- | -------------------------------------- | -------------------- |
| `op`                                                  | `/opt/homebrew/bin`                    | `~/.nix-profile/bin` |
| `ansible-playbook`, `ansible-galaxy`, `kubectl` tools | `/etc/profiles/per-user/<account>/bin` | `~/.nix-profile/bin` |
| `sshpass` tool                                        | `/opt/homebrew/bin`                    | not available        |

The programs of a Nix profile must lead into `/nix/store`. `~` is the account's home folder
as the system records it, not `HOME`.

| Job                                          | Changes anything | On firstmate | `--input`                               | `--output` |
| -------------------------------------------- | ---------------- | ------------ | --------------------------------------- | ---------- |
| `pihole:phone-status`                        | no               | yes          |                                         | no         |
| `unifi:probe`, `unifi:ci-probe`              | no               | yes          |                                         | yes        |
| `unifi:storage-plan`, `unifi:storage-verify` | no               | yes          |                                         | yes        |
| `unifi:ci-plan`, `unifi:ci-verify`           | no               | yes          | `CI_MACBOOK_IPS`, such as `192.0.2.10`  | yes        |
| `stream-token:check`                         | no               | yes          |                                         | yes        |
| `cluster:status`                             | no               | yes          |                                         | yes        |
| `pbs:deploy`                                 | yes              | no           | `PBS_ENABLE_NUT`, `0` or `1` (required) | no         |

`--output` saves what a read job printed, with the values it was given replaced by `[redacted]`. A
setting shorter than four characters (an address, host name or user name) is replaced only where it
stands alone; any other field that short stops the run with `FIELD_FORMAT`. A job that changes
something returns only its receipt. Nx's cache of a run is kept in a folder that goes with it, and
the copy of the task's output that Nx writes there is left empty.

No job deploys the backup server from a phone. The `pbs:deploy` entry is not marked for firstmate, and Andrew
runs the deploy himself in Terminal on the MacBook Pro
([PBS](../../resources/pbs/README.md)).

The receipt holds the job, the revision, whether the job changes anything, its `--input`, the stage,
the `FIELD` (`item/field`) or `TOOL` that stopped it, if one did, and the exit status. It is an unsigned log written by the same user, not proof against tampering;
Infinitary records the approval and use separately.

| `STAGE`                                         | What stopped the run                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| `OK`                                            | Nothing                                                                     |
| `START`, `WORKTREE`, `ROOT_ENV`, `NODE_VERSION` | The token is missing, or the worktree or Node is not as above               |
| `JOB_LIST`, `INPUT`, `OUTPUT`                   | An unknown job, a refused `--input` or `--output`                           |
| `NOT_ON_FIRSTMATE`                              | The entry is not marked to run on firstmate                                 |
| `UPDATE_WINDOW`                                 | A changing job could run into the nightly update                            |
| `BUSY`                                          | Another changing job is running                                             |
| `TOOL`                                          | The program the `TOOL` line names is missing from its location or unsafe    |
| `CHECKOUT_COPY`                                 | The private copy of `--revision` or its packages could not be made          |
| `VAULT_SCOPE`, `ITEM_LOOKUP`, `VAULT_READ`      | The account's vaults are not `home-ops` and `agents`, or a field is missing |
| `FIELD_FORMAT`                                  | A public key field OpenSSH cannot read as one key, or a too short field     |
| `RATE_LIMIT` (exit 75)                          | 1Password's rate limit. Wait; the launcher never retries                    |
| `JOB`, `TIMEOUT`, `CLEANUP`                     | The job failed, ran out of time, or left its SSH agent running              |

The launcher reads the list as `--revision` holds it, and runs the job from a private copy of that
revision. For an Nx target, Yarn installs the packages there from the committed cache, without network
or build scripts. The checkout needs no install of its own, and nothing in it reaches the job, during
the run or left from before. What a job writes in its copy is deleted with it.

The worktree still has to be clean. On Linux a `yarn install` in it swaps packages in the committed cache, so
start a job from a worktree without one, or restore `.yarn/cache` first.

The committed cache holds macOS on Apple silicon. On Linux the launcher takes the packages only a Mac
installs out of the copy's cache and puts in the Linux x64 ones from [`.yarn/linux-x64`](../../.yarn/linux-x64).
Yarn needs all of them, also those no job loads. A change that moves one of these packages to another version
has to move its Linux archive too, or `yarn nx test scripts` fails. To refresh them, on Linux x64, with `$copy`
a new empty folder:

```sh
git archive HEAD | tar -x -C "$copy"
(cd "$copy" && yarn install --mode=skip-build)
rm .yarn/linux-x64/*.zip
cp "$copy"/.yarn/cache/*-linux-x64-*.zip .yarn/linux-x64/
(cd .yarn/linux-x64 && sha512sum -- *.zip > checksums.sha512)
```

The install and the job get an empty `HOME` of their own, so Yarn, Ansible and curl take no settings or
plugins from the account's home folder. Yarn reads only the revision's `.yarnrc.yml`. Ansible reads only
[`home-ops-ansible.cfg`](home-ops-ansible.cfg), with the collections installed with Ansible itself.

A service account on a personal or family plan gets 1,000 requests a day. The launcher reads each
field once, by vault and item ID. Two items with one title in a vault stop the run.

## What a job gets

The token stays in the launcher and is dropped before the job starts.

On firstmate, other programs of the same account cannot read the token from `/proc` once the launcher's code
runs. It turns off core dumps and tracing for itself first, before its other imports, and it starts `op` from a
copy in memory that the account can run but not read, so `op` is protected the same way. It ends every process
`op` left running as soon as the fields are read.

One window remains. Until Python has started and read the launcher, its environment, the token included, can be
read by any program of the same account. That took 10 to 15 milliseconds in 30 measured runs on firstmate. A
program that watches for the launcher at that moment could take the token.

- `op` in the job is a stand-in that answers only `op read` of the fields the entry names, from
  memory. Every other `op` command fails.
- An entry with `sshKeys` gets a private `ssh-agent` holding only those keys, which is stopped after
  the job. `ssh`, `scp` and `sftp` in the job use that agent, or none, whatever `IdentityAgent` the
  user's SSH configuration names.
- The job and every program in its process group are stopped when it ends, runs out of time or the run
  is cancelled. A program that leaves the group, such as a playbook run with its own stop signal, is left
  to the job to stop.

The launcher checks that the account sees exactly `home-ops` and `agents`. An approved run holding
that token can read both vaults, so approving a task does not limit the token to one job. The owner
stated that the account was created read-only; write access was not tested.

## Add a job

A job is one entry of [`home-ops-jobs.json`](home-ops-jobs.json), added in the change that adds its
code, and reviewed like code: what it names is what it can read.

| Key                | Meaning                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `changes`          | Required. Whether the job changes anything                                                       |
| `firstmate`        | Whether it may run on firstmate. Never for the classes under "What runs on firstmate"            |
| `timeoutSeconds`   | Required. At most 1800                                                                           |
| `target`/`command` | One of them: an Nx target, or a command run from the repository root                             |
| `reads`            | `op://` references the job may `op read`                                                         |
| `inputReads`       | By `--input` value, more references that only a run with that input reads and needs              |
| `publicKeys`       | References among those that must hold one public key line, checked before the job starts         |
| `sshKeys`          | `op://.../private key?ssh-format=openssh` references loaded into the job's agent                 |
| `env`              | Environment variables. `{field:op://...}`, `{file:name}` and `{agent}` are filled in             |
| `tools`            | Programs from the table above, which the job finds on its `PATH`                                 |
| `files`            | Public files made for the job: `publicKey`, `fingerprint`, or `host` and `hostKey` (known_hosts) |
| `args`             | Arguments. `{file:name}`, `{agent}` and `{input}` are filled in, never a field                   |
| `input`            | One checked, non-secret value: `pattern`, and `env` or `option` for where it goes                |
| `output`           | Allow `--output`. Only with `changes` false                                                      |

References name items by title; the launcher turns them into IDs.

## Tests

`yarn nx test scripts` runs `scripts/tests/home-ops-jobs.test.sh`, `home-ops-ssh.test.sh` and the
launcher tests in containers with stand-in 1Password items and no network. `home-ops-token.test.sh` reads
`/proc` as another program of the account would, and `home-ops-packages.test.sh` installs the checkout's
packages for Linux x64.
`scripts/tests/home-ops-launcher-journey.sh` checks the real Yarn and Nx path; run it when the
launcher or its coverage changes.
