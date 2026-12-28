# Home Ops jobs from a phone

[`with-home-ops-secrets`](with-home-ops-secrets) runs one job of the reviewed list,
[`home-ops-jobs.json`](home-ops-jobs.json), with the Home Ops service account token. The run is
approved once in Infinitary Secrets, from a phone, so no 1Password prompt waits on Andrew's
MacBook Pro. It does not fall back to the 1Password app.

Crew jobs are to run on firstmate, and live crew runs wait until the launcher supports it: until then, a
crew requests no live run. The locations on this page are those of a Mac.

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

| Tool                                            | Location                                                |
| ----------------------------------------------- | ------------------------------------------------------- |
| `ansible-playbook`, `ansible-galaxy`, `kubectl` | `/etc/profiles/per-user/<account>/bin`, in `/nix/store` |
| `sshpass`                                       | `/opt/homebrew/bin`                                     |

| Job                                          | Changes anything | `--input`                               | `--output` |
| -------------------------------------------- | ---------------- | --------------------------------------- | ---------- |
| `pihole:phone-status`                        | no               |                                         | no         |
| `unifi:probe`, `unifi:ci-probe`              | no               |                                         | yes        |
| `unifi:storage-plan`, `unifi:storage-verify` | no               |                                         | yes        |
| `unifi:ci-plan`, `unifi:ci-verify`           | no               | `CI_MACBOOK_IPS`, such as `192.0.2.10`  | yes        |
| `stream-token:check`                         | no               |                                         | yes        |
| `cluster:status`                             | no               |                                         | yes        |
| `pbs:deploy`                                 | yes              | `PBS_ENABLE_NUT`, `0` or `1` (required) | no         |

`--output` saves what a read job printed, with the values it was given replaced by `[redacted]`. A
setting shorter than four characters (an address, host name or user name) is replaced only where it
stands alone; any other field that short stops the run with `FIELD_FORMAT`. A job that changes
something returns only its receipt. Nx's cache of a run is kept in a folder that goes with it, and
the copy of the task's output that Nx writes there is left empty.

Before the first `pbs:deploy` from a phone, save two fields in the `home-ops` vault, each one public
key line: `andrew-mbp/public-key` ([why](../../resources/pbs/README.md#andrews-ssh-key)) and
`pbs/ssh-host-key`, the key of the PBS VM as read at its console. The job sends the login password
only to the machine holding that key.

The receipt holds the job, the revision, whether the job changes anything, its `--input`, the stage,
the `FIELD` (`item/field`) or `TOOL` that stopped it, if one did, and the exit status. It is an unsigned log written by the same user, not proof against tampering;
Infinitary records the approval and use separately.

| `STAGE`                                         | What stopped the run                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------------- |
| `OK`                                            | Nothing                                                                     |
| `START`, `WORKTREE`, `ROOT_ENV`, `NODE_VERSION` | The token is missing, or the worktree or Node is not as above               |
| `JOB_LIST`, `INPUT`, `OUTPUT`                   | An unknown job, a refused `--input` or `--output`                           |
| `TOOL`                                          | The program the `TOOL` line names is missing from its location or unsafe    |
| `CHECKOUT_COPY`                                 | The private copy of `--revision` or its packages could not be made          |
| `VAULT_SCOPE`, `ITEM_LOOKUP`, `VAULT_READ`      | The account's vaults are not `home-ops` and `agents`, or a field is missing |
| `FIELD_FORMAT`                                  | A public key field OpenSSH cannot read as one key, or a too short field     |
| `RATE_LIMIT` (exit 75)                          | 1Password's rate limit. Wait; the launcher never retries                    |
| `JOB`, `TIMEOUT`, `CLEANUP`                     | The job failed, ran out of time, or left its SSH agent running              |

The launcher reads the list as `--revision` holds it, and runs the job from a private copy of that
revision. For an Nx target, Yarn installs the packages there from the committed cache, without network
or build scripts. The checkout needs no install of its own, and nothing in it reaches the job, during
the run or left from before. The committed cache holds macOS on Apple silicon; on another platform an
Nx target stops at `CHECKOUT_COPY`. What a job writes in its copy is deleted with it.

The install and the job get an empty `HOME` of their own, so Yarn, Ansible and curl take no settings or
plugins from the account's home folder. Yarn reads only the revision's `.yarnrc.yml`. Ansible reads only
[`home-ops-ansible.cfg`](home-ops-ansible.cfg), with the collections installed with Ansible itself.

A service account on a personal or family plan gets 1,000 requests a day. The launcher reads each
field once, by vault and item ID. Two items with one title in a vault stop the run.

## What a job gets

The token stays in the launcher and is dropped before the job starts.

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
launcher tests in containers with stand-in 1Password items and no network.
`scripts/tests/home-ops-launcher-journey.sh` checks the real Yarn and Nx path; run it when the
launcher or its coverage changes.
