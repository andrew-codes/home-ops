# ops-runner

An isolated runner that runs one reviewed home-ops job for any of our computers, so that the
1Password values it needs are read on the runner, and the answer to the computer that asked does not include their plaintext. The only job is sealing the
`mqtt-credentials` Secret.

**Disabled.** `runnerEnabled` in [`scripts/vm.ts`](scripts/vm.ts) is `false`: `provision` and
`deploy` stop before they read anything, Terraform's `enabled` variable defaults to `false`, and the
play's `ops_runner_enabled` does too. No released Infinitary app can sign the runner's approvals yet,
and no grant, approver or 1Password token is set up anywhere.

## Who can read the values

| Who                                                  | Can read the values?                       |
| ---------------------------------------------------- | ------------------------------------------ |
| A computer that asks for a job                       | No. It gets a sealed manifest or a reason. |
| The runner's service                                 | Yes, while it runs the job.                |
| Administrators of the runner and of its Proxmox host | Yes. They are trusted.                     |

The 1Password service account token is scoped to a whole vault. The recipe, not the token, limits
what a job reads.

## How a job runs

A requester sends one line of canonical JSON (sorted keys, no spaces) over SSH. Its SSH key decides
who it is. Every message names the protocol `runner-job-approval-v1`; anything else is refused.

| Request  | Fields beside `op` and `protocol`                                                                   |
| -------- | --------------------------------------------------------------------------------------------------- |
| `hello`  | none                                                                                                |
| `submit` | `mode` (`once` or `standing`), `recipe`, `inputs` (`name`, `namespace`), and `grant` for `standing` |
| `decide` | `decision`, `signature`                                                                             |
| `status` | `jobId`                                                                                             |

```sh
printf '%s' '{"op":"hello","protocol":"runner-job-approval-v1"}' | ssh ops-runner
```

- `once`: `submit` answers `waiting` with a job (JobV1) signed by the runner, which lasts five
  minutes. An enrolled approver signs an `allow-once` decision for that exact job, and `decide` runs it.
- `standing`: `submit` runs at once if a signed, unrevoked grant covers this requester and recipe.
- The answer is `completed` with `sealed-manifest/1`, or `rejected` or `failed` with a reason:
  `unsupported`, `access-denied`, `scope-mismatch`, `expired`, `policy-unavailable`,
  `invalid-proof`, `replayed`, `revoked`, `resolver-failed`, `seal-failed` or
  `internal`. `status` returns a job's answer again, or `unknown` for a run the service did not
  finish. Nothing is run twice.

A challenge is spent, and the spend written to disk, before the first secret is read. The policy,
grant or approver, and requester are checked again before each read, under the same lock that
revocation takes. A revocation therefore stops queued runs and the next read; it cannot recall a
value already read.

The signatures are ECDSA P-256 with SHA-256, DER, base64. Each is over a domain line and the
canonical JSON: `infinitary-runner-job/1`, `infinitary-runner-decision/1` and
`infinitary-runner-grant/1`, each followed by a newline.

## The recipe

[`src/recipe.json`](src/recipe.json) pins the Secret's name and namespace, each 1Password reference,
the sealing certificate, the service's source, and the `op` and `kubeseal` programs. The runner
refuses everything when a pinned file differs. A change to the service's source needs the new digest
in the recipe, which is reviewed like any code:

```sh
node -e 'import("./src/runner/policy.mts").then((m) => console.log(m.artifactDigest("src/runner")))'
```

A change to the recipe ends every standing grant for it.

## Deployment

[`src/provision/provision.tf`](src/provision/provision.tf) defines a small VM without a guest agent.
[`src/deployment/deploy.yml`](src/deployment/deploy.yml) installs:

- the service as `opsrunner`, under systemd, with the token handed to it as a credential
- an `opsclient` account that each requester's key opens into one forced command, with no shell,
  terminal or forwarding
- a firewall that allows SSH in from `ops-runner/ssh-sources` only, and lets the service open
  connections to nothing but HTTPS at the 1Password domains

The firewall also lets the time service send NTP, lets root and apt fetch updates, and lets the service
look up names through the local resolver. A lookup leaves the machine, so it stays a way to send data.

Proxmox's nightly backup leaves this VM's disk out. Rebuild the VM; never restore it or roll it back
to a snapshot, because both bring back the token and revoked grants.

`provision` checks the certificate of the configured Proxmox API address before it sends the password; its `provision.tf` fixes that check on. Before
the first run, the MacBook Pro must trust the cluster's CA for pve-next, as
[The Proxmox certificate](../k8s/README.md#the-proxmox-certificate) says.

Both run from Andrew's MacBook Pro only. The runner's VM and its Proxmox host must never be
administered by an AI agent: no agent key, agent forwarding, shared mount or CI job.

### Before enabling

1. A released Infinitary app signs `runner-job-approval-v1` decisions, shown to work from a phone
   against a disposable runner.
2. In a reviewed change, turn on `runnerEnabled` and set `ops_runner_home_id` in
   [`src/deployment/vars/main.yml`](src/deployment/vars/main.yml) to the id the approving app reports
   for this home. It is `unpaired` until then. Production use needs its own approval.
3. Fill in the `ops-runner` fields in 1Password, then run `yarn nx run ops-runner:provision`, save the VM's
   [host key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes) with `scripts/bin/save-host-key ops-runner`, comparing it at the VM's console, and run
   `yarn nx run ops-runner:deploy`.
4. On the runner, its administrator creates `/etc/ops-runner/op-token` (owner root, mode 0600) with a
   read-only service account for the `home-ops` vault. Then set `ops_runner_serving` and deploy again.
5. Enroll the phone. The runner's service account must be able to read every file you give
   `ops-runner-admin`:

   ```sh
   sudo install -m 644 phone.pub /etc/ops-runner/phone.pub
   sudo ops-runner-admin approver-add phone 1 /etc/ops-runner/phone.pub
   ```

For a standing grant, also:

1. On a computer no agent can reach, make the grant authority's key and keep its private half outside
   the `home-ops` vault:

   ```sh
   openssl ecparam -name prime256v1 -genkey -noout -out authority.key
   openssl ec -in authority.key -pubout -out authority.pub
   ```

2. In this folder, print the recipe digest the grant must hold:

   ```sh
   node -e 'import("./src/runner/policy.mts").then((m) => console.log(m.recipeDigest(require("./src/recipe.json"))))'
   ```

3. Write the grant as one line of canonical JSON, keys in this order, and sign it. `policyRevision`
   is `ops_runner_policy_revision`, `runner` is `ops_runner_runner_id`, and `home` is
   `ops_runner_home_id`:

   ```sh
   GRANT='{"expires":null,"grantId":"seal-mqtt","home":"<home id>","policyRevision":1,"project":"home-ops","recipeDigest":"<digest>","requesters":["andrew-mbp","firstmate"],"runner":"home-ops-runner"}'
   SIGNATURE=$(printf 'infinitary-runner-grant/1\n%s' "$GRANT" | openssl dgst -sha256 -sign authority.key | openssl base64 -A)
   printf '{"grant":%s,"signature":"%s"}\n' "$GRANT" "$SIGNATURE" > grant.json
   ```

4. Copy `authority.pub` and `grant.json` to the runner and install them:

   ```sh
   sudo install -m 644 authority.pub grant.json /etc/ops-runner/
   sudo ops-runner-admin authority-set /etc/ops-runner/authority.pub
   sudo ops-runner-admin grant-install /etc/ops-runner/grant.json
   ```

## Administration

Run on the runner with `sudo`:

| Command                                                         | Effect                                                                      |
| --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `ops-runner-admin runner-key`                                   | The public key an approving app pins.                                       |
| `ops-runner-admin approver-add <device> <generation> <key.pem>` | Enrolls a phone. A later generation replaces it; an earlier one is refused. |
| `ops-runner-admin approver-revoke <device>`                     | Removes a phone.                                                            |
| `ops-runner-admin authority-set <key.pem>`                      | The key that may sign standing grants.                                      |
| `ops-runner-admin grant-install <file>`                         | Installs a signed grant. A grant id is never reused.                        |
| `ops-runner-admin grant-revoke <id>`                            | Revokes it, for queued and future runs.                                     |
| `ops-runner-admin history`                                      | Who asked for what, and what happened. No values.                           |

A grant is `{"grant":{...},"signature":"..."}` in canonical JSON, with `grantId`, `policyRevision`,
`runner`, `home`, `project`, `requesters` (sorted), `recipeDigest` and `expires` (milliseconds, or
`null` for until revoked).

Raise `ops_runner_policy_revision` when you change who may ask for what. Grants signed for the old
revision stop working. A runner config with a lower revision than the runner has already seen
refuses every job (`policy-unavailable`), and the runner keeps the higher revision it stored.

The policy store is `/var/lib/ops-runner`. If it is lost, damaged or older than its own write count,
the runner refuses everything. Do not copy an old one back. To start again, remove the folder, run
`ops-runner-admin init`, enroll approvers again and have new grants signed; the runner has a new key.

## Onboarding a computer

Each computer gets its own key, made on that computer and never copied. The computer's own Ansible
project makes the key and writes the SSH entry. None of them does it yet: that work belongs to
enabling the runner.

| Computer             | `<id>`        | Ansible project          | Notes                                                                                                            |
| -------------------- | ------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Andrew's MacBook Pro | `andrew-mbp`  | `apps/andrew-mbp`        | Away from home it connects through the tailnet's subnet route, so `ssh-sources` must allow the router's address. |
| firstmate            | `firstmate`   | `resources/firstmate-vm` | The key belongs to the account Infinitary runs as.                                                               |
| windows-dev          | `windows-dev` | `resources/windows-dev`  | In PowerShell, pipe the request: `'{"op":"hello","protocol":"runner-job-approval-v1"}' \| ssh ops-runner`.       |
| Mac mini             | `mac-mini`    | `apps/mac-mini`          | Only the agents' account, never the CI account, and only once the Mac mini has joined.                           |

1. The computer's project makes `~/.ssh/ops-runner`, an ed25519 key with no passphrase and the
   comment `<id>@ops-runner`, for the account that will ask. It adds to that account's `~/.ssh/config`:

   ```
   Host ops-runner
     HostName <the runner's address>
     User opsclient
     IdentityFile ~/.ssh/ops-runner
     IdentitiesOnly yes
     ForwardAgent no
   ```

2. Put the public half into the 1Password field `ops-runner/<id>-key`.
3. From Andrew's MacBook Pro, `yarn nx run ops-runner:deploy`.
4. On the computer, run the `hello` request above. The answer names its `requester` id.

A key lets anything running as that account ask for jobs. It approves nothing by itself, but a
standing grant that lists the computer lets it run the reviewed recipe without asking.

## Removing a computer or all access

To remove a computer:

1. `ops-runner-admin grant-revoke` every grant that lists it. This stops queued runs at once.
2. Empty its `ops-runner/<id>-key` field and run `yarn nx run ops-runner:deploy`. Raise
   `ops_runner_policy_revision` if you are keeping a grant for the other computers, and sign a new one.
3. Have the computer's Ansible project remove `~/.ssh/ops-runner` and the `Host ops-runner` entry.

To remove a phone, `ops-runner-admin approver-revoke <device>`, and unpair it in Infinitary.

To stop all access: `sudo systemctl disable --now ops-runner`, delete the service account in
1Password, and delete `/etc/ops-runner/op-token`. If the token may have leaked, rotate the values it
could read; the runner cannot recall them.

## Testing

```sh
yarn nx run ops-runner:test          # the real service with disposable keys and a stand-in `op`
yarn nx run ops-runner:test/deploy   # the play against a disposable container (needs Docker 28 or newer)
yarn nx run ops-runner:lint
```

`test` needs `kubeseal` and `openssl` on the PATH. `test/deploy` also needs `ansible-playbook`: without it the target
fails, or passes without a run if [`HOME_OPS_TESTS_WITHOUT_ANSIBLE=1`](../../README.md#tests-that-need-ansible) is set.
Neither target reaches 1Password's service, Proxmox or a cluster. In `test/deploy`, a local container answers for every
1Password name. The play still downloads the pinned programs, the 1Password CLI among them, from their public download
servers.
