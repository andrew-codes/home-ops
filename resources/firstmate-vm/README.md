# firstmate-vm

The `firstmate` development VM on `pve-next`: Ubuntu 24.04 LTS with an XFCE desktop, 32 vCPUs
(CPU type `host`), up to 48 GiB of memory (ballooned down to 24 GiB under host pressure) and a
1 TiB thin disk. It runs [Infinitary](https://getinfinitary.com/) and is where the day-to-day
development happens, so it carries the QEMU guest agent, an admin account from 1Password and the
personal-profile devtools.

**The VM is live.** An agent session must never run `provision`, `resize-disk`, `deploy` or `verify` against it. It runs
`kernel-limits`, [`infinitary-computers`](#infinitary-computers-in-grafana) (see [AGENTS.md](AGENTS.md)) and
[`tailscale-update`](#updating-tailscale-without-a-full-deploy) only after the captain's yes. What the code and tests could not check is listed in [Not verified](#not-verified).

## Run order

`plan` and `provision` check the certificate of the configured Proxmox API address before they send the password; each `provision.tf` fixes that check on. **On the MacBook Pro**, trust the cluster's CA for pve-next first, once, as
[The Proxmox certificate](../k8s/README.md#the-proxmox-certificate) says. The
CI cluster uses the same trust, so a computer that already has it needs no new step.

These steps built the VM, which is running now. Only a rebuild needs all of them. To change a setting of the
VM itself, see [Resizing, rebuilding, removing](#resizing-rebuilding-removing). To change what is set up inside
it, plan a safe window before running `deploy` and then `verify`. The deploy can restart Tailscale.

`provision` stops before it changes anything if the VM does not fit in the host's memory next to k8s-main
and windows-dev. Both were made smaller on 2026-12-14, so it fit. The 48 GiB windows-dev declaration from
2026-12-22 was never applied; its running and declared size is 32 GiB. See [Memory budget](#memory-budget).

The `nx` commands read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot
see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

1. Create the 1Password fields below (`keyring-password` included: `provision` needs it), the Tailscale auth key field (see [Tailscale](#tailscale)) and the two TrueNAS fields the first `deploy` needs (see [Home Assistant config share](#home-assistant-config-share)).
2. `OP_VAULT=home-ops yarn nx run firstmate-vm:plan` shows what Terraform would create and changes nothing.
3. `OP_VAULT=home-ops yarn nx run firstmate-vm:provision` creates the VM.
4. `OP_VAULT=home-ops yarn nx run firstmate-vm:deploy` sets up the guest. Drain active work and plan a safe window before running it again.
5. `OP_VAULT=home-ops yarn nx run firstmate-vm:verify` prints PASS or FAIL per check.

| Target                            | What it does                                                                                                                                                         | Changes something |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `plan`                            | `terraform init` and `terraform plan` only.                                                                                                                          | No                |
| `provision`                       | Terraform plan, then prepares the host, applies that plan and waits for the guest agent and SSH.                                                                     | Yes               |
| `deploy`                          | Ansible over SSH as the admin user. Applies devtools and `kernel-limits` too; pass `--devtools=false` to skip it for one run.                                        | Yes               |
| `resize-disk`                     | [Grows the disk](#growing-the-disk) of the VM that exists to the declared size, without a restart. Run once after that size changed; `provision` never does it.      | Yes               |
| `kernel-limits`                   | Raises the guest's [inotify limit](#inotify-limit-for-container-tests) and nothing else. Restarts nothing, so it needs no safe window.                               | Yes               |
| `infinitary-computers`            | Installs the [sender](#infinitary-computers-in-grafana) behind the computers dashboard and nothing else. Restarts nothing, so it needs no safe window.               | Yes               |
| `verify`                          | Checks over SSH. Exits non-zero when any check fails. Its only write is one probe file, created and removed in the share's `.git`.                                   | Probe file only   |
| `clean/provision`, `lint`, `test` | Drop the clone's Terraform working files, check syntax and formatting, run the jest, Python, Terraform and alert rule tests (the last need Docker). No host contact. | Local only        |

`test` runs the Python tests several at a time with [`tests/run_in_parallel.py`](tests/run_in_parallel.py),
one per processor it may use unless `FIRSTMATE_VM_TEST_JOBS` sets how many. Most of them run a whole
Ansible play, so one after another they take about an hour. `test_verify.py` holds most of those plays, so it
runs its tests several at a time by itself too, with the same setting
([`tests/parallel_suite.py`](tests/parallel_suite.py)). From `resources/firstmate-vm`:

```sh
python3 -m unittest discover -s tests -p test_verify.py
```

On Dec 25, 2026 its 110 tests took about 4 minutes on 16 processors of the VM and about 12 minutes on 4.

## 1Password CLI

Deploy leaves an existing working `op` in place. Otherwise it installs only the binary from a pinned,
checksum-checked release archive. Verify runs `op --version` as the admin user and reports PASS or FAIL.

For a CLI-only install and version check, run `OP_VAULT=home-ops yarn nx run firstmate-vm:deploy-op`
from Andrew's MacBook Pro with approval. It requires direct SSH and an already verified server key in
`~/.ssh/known_hosts`. It refuses configured proxies and does not change SSH trust. This target restarts nothing. It does not install the app,
configure a 1Password account.

Live Home Ops commands run here only as jobs of the [reviewed list](../../scripts/bin/home-ops-jobs.md), with a
service account token that Infinitary Secrets holds. The job launcher takes `op`, `ansible-playbook`,
`ansible-galaxy`, `go`, `kubectl` and `terraform` from the admin's Nix profile, `~/.nix-profile/bin`, which [devtools](#devtools)
fills, and not an `op` installed elsewhere. It takes [`rclone`](#rclone) from the Nix store.

For live verification, compare `/proc/sys/kernel/random/boot_id`, the LightDM start timestamp and
Infinitary's user-service `InvocationID` before the install, after it, and after the rerun. A version
and a zero-change recap do not show whether the guest or service restarted.

## How it is built

It follows [`resources/k8s`](../k8s/README.md) and [`resources/windows-dev`](../windows-dev/README.md):
Ansible prepares the host, Terraform (Telmate `proxmox` provider, same pinned version, state in the shared Backblaze bucket)
defines the VM, Ansible sets up the guest.

| Step | Tool      | File                                               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---- | --------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | Terraform | [`provision.tf`](src/provision/provision.tf)       | Defines the one VM: q35, OVMF, `host` CPU, balloon, virtio disk and NIC, guest agent, cloud-init, `prevent_destroy`, and the `args` line the [keyring unlock](#the-keyring-opens-by-itself) needs. Plans only: `provision` stops here, with the host and the VM unchanged, when the plan would delete the VM, [change a cloud-init value](#resizing-rebuilding-removing) or move the EFI disk of a running VM.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 2    | Ansible   | [`pve-prepare.yml`](src/provision/pve-prepare.yml) | Stops when the VM exists and the shared Terraform state does not hold it. Checks the guest id, the Ubuntu template, the memory budget and the thin pool, enables snippets, writes the cloud-init user-data snippet and what the [keyring unlock](#the-keyring-opens-by-itself) needs. Reads every other guest and changes none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 3    | Terraform | [`provision.tf`](src/provision/provision.tf)       | Applies the plan of step 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 4    | Ansible   | [`provision.yml`](src/provision/provision.yml)     | Checks the VM's settings for the [keyring unlock](#the-keyring-opens-by-itself), then waits for the guest agent and port 22.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 5    | Ansible   | [`deploy.yml`](src/deployment/deploy.yml)          | Guest agent, admin user (key, sudo, password hash), base packages, time zone, the [inotify limit](#inotify-limit-for-container-tests), the [Home Assistant config share](#home-assistant-config-share), XFCE, LightDM, xrdp on loopback, [console and RDP together](#using-rdp-and-the-console-together), the [keyring and keyboard](#keyring-and-keyboard-over-rdp) fixes, Infinitary, [what a restart needs](#after-a-restart), its [nightly update](#nightly-update), the [computers sender](#infinitary-computers-in-grafana), the [Collector for Infinitary's spend](#infinitary-spend-in-grafana), the [devtools](#devtools) step, then what the repository's tests need: a default [Yarn](#yarn-and-the-full-test-run), [PowerShell](#powershell), [kind](#kind-for-throwaway-cluster-checks), [Git LFS](#git-lfs) and [rclone](#rclone). |
| 6    | Ansible   | [`verify.yml`](src/deployment/verify.yml)          | PASS or FAIL for each item. It fails the run when any item fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## The VM

| Setting           | Value                                                            | Why                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| VM id, name       | `30100`, `firstmate`                                             | Outside the `1<ip>` (k8s-main) and `2<ip>` (containers) ranges, and next to windows-dev (`30000`).                                             |
| Clone             | the Ubuntu 24.04 template (`proxmox/vm-template-id`), full clone | The template is only read. No home-ops play builds it now: `resources/k8s` builds its template on pve-node-2 under its own ID.                 |
| CPU               | `host`, 1 socket x 24 cores, `units` 50, no limit or affinity    | Under contention, k8s-main and windows-dev each get twice firstmate's CPU share. The replay at 24 leaves about six threads for windows-dev.         |
| Memory            | 49152 MiB (48 GiB) maximum, 24576 MiB (24 GiB) balloon floor     | pve-next's memory target is set to 85% on 2026-12-30; see [Memory budget](#memory-budget).                                                     |
| Machine, firmware | `q35`, OVMF with a 4m EFI disk                                   | As asked. The template is a SeaBIOS one; its clone boots with OVMF.                                                                            |
| System disk       | 1024 GiB on `local-lvm`, `scsi0`, virtio-scsi, discard, thin     | Proxmox's 1T, and only used blocks count. The size of a new VM; the VM that exists grows [in a step of its own](#growing-the-disk).            |
| Network           | virtio on `vmbr0`, static address from cloud-init                | As k8s-main: `firstmate-vm/ip`, gateway `unifi/ip`.                                                                                            |
| Display           | `virtio` VGA                                                     | A resizable Proxmox console.                                                                                                                   |
| Start             | at node boot, order 5                                            | After k8s-main (3).                                                                                                                            |
| Guard             | `prevent_destroy`                                                | A plan that would destroy the VM stops instead. Remove the line by hand, deliberately, to rebuild.                                             |
| Backup            | in the nightly PBS job                                           | The job covers every guest but the two CI machines (`apps/pve`), so it includes this VM. A 1 TiB VM with churny caches makes a heavier nightly job. |

## Memory budget

`pve-next` has 123.5 GiB. Grafana shows windows-dev pinned at its configured memory by GPU passthrough; the host
takes about 6.3 GiB and the two containers about 5 GiB. The 85% memory target was set at about 4:29 PM New York
time on Dec 30, 2026. From 4:30 to 5:11 PM, used memory was above 80% in all 42 one-minute readings and peaked at
83%, while Proxmox continued giving memory out. firstmate grew from 33.5 GiB at 4:29 PM to 47.9 GiB of its 48 GiB
maximum at 4:56 PM, and windows-dev reached 32 GiB. At least 21.0 GiB remained available, swap did not grow, and
guest memory pressure was 0. These readings show a limit above 83%, not the exact 85%; no memory return at 85%
was observed.

| Claim                           | GiB         |
| ------------------------------- | ----------- |
| Host (Proxmox, QEMU, cache)     | 6.3         |
| Containers (pihole1, tailscale) | 5           |
| windows-dev                     | 32          |
| k8s-main                        | 24          |
| firstmate maximum               | 48          |
| **Total**                       | **115.3**   |
| **Below 123.5 by**              | **about 8** |

The configured maximums now fit on `pve-next`. The target is configured to 85%, but these readings show a limit
above 83%, not the exact 85%; no memory return at 85% was observed. windows-dev's 32 GiB floor means it keeps all
its memory. The measurements are in windows-dev's [Room on `pve-next`](../windows-dev/README.md#room-on-pve-next).
Without k8s-main on `pve-next`, the host's own use and the other claims add up to 91.3 GiB.

`pve-prepare.yml` is stricter on purpose: it adds the **configured maximum** of every running guest
(not the 6.3 GiB the host really takes), this VM's maximum and an 8 GiB reserve, and stops when the
sum is above the host's memory. It reads the guests live, so it notices when one of them grows again.
The configured maxima are 48 + 32 + 24 GiB for firstmate, windows-dev and k8s-main. The two running LXC
containers' configured maxima add 5 GiB (pihole1 4 GiB and tailscale 1 GiB); with the 8 GiB reserve, the check
totals 117 GiB, 6.5 GiB below 123.5 GiB. If k8s-main returns at 64 GiB, it fails, names the numbers and
changes nothing. It reads every guest in the Proxmox cluster
(`pvesh get /cluster/resources`) and counts only the running guests on `pve-next`, because only those share
its memory. A guest that moves to another cluster node, such as k8s-main on `pve-node-2`, leaves the budget,
and windows-dev's 32 GiB still counts.

- k8s-main uses about 6.8 GiB at the worst sustained moment (27 days of node and container
  metrics) and 21 GiB at the single worst working-set peak, so 24 GiB is generous. Its old 64 GiB let the
  guest hoard host memory as page cache.
- 64 GiB for firstmate does not fit beside windows-dev at 32 GiB and k8s-main at 24 GiB. The two running LXC
  containers' configured maxima total 5 GiB; with the 8 GiB reserve, the check totals 133 GiB, 9.5 GiB above
  the host's 123.5 GiB. The maximum is a constant in [`scripts/vm.ts`](scripts/vm.ts), and `tests/test_deploy.py`
  keeps it equal to the `pve-prepare.yml` default.
- The balloon floor is what Proxmox squeezes the VM to when the host runs short.

## Admin account and 1Password

Create the item `firstmate-vm` in the vault `OP_VAULT` points to (`home-ops`) with these fields. The
rest is already there for k8s-main, windows-dev and the cluster commands of `apps/pve` (`pve-next/host`,
`pve-next/password`, `pve-next/ssh-host-key`, `proxmox-ssh-key/public`, `proxmox/nameserver`, `proxmox/vm-template-id`,
`unifi/ip`, and `truenas/ip` for the Home Assistant config share).

| Field                | Content                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ip`                 | The VM's static IPv4 address: free, outside the DHCP range, not `k8s/ip`.                                                                              |
| `username`           | The admin account. Lowercase letters, digits, `_` and `-`, starting with a letter or `_`, at most 31 characters, not `root`, `admin` or `ubuntu`.      |
| `password`           | The account's password, one line. Concealed field.                                                                                                     |
| `public`             | The SSH public keys, one per line (`ssh-ed25519 AAAA... comment`). The private halves stay in the 1Password SSH agent.                                 |
| `tailscale-auth-key` | A Tailscale auth key, see [Tailscale](#tailscale). Optional once the node is on the tailnet.                                                           |
| `truenas-username`   | The TrueNAS account that mounts the Home Assistant config share, see [Home Assistant config share](#home-assistant-config-share).                      |
| `truenas`            | That account's SMB password, one line. Concealed field. Optional once the guest holds its credentials file.                                            |
| `keyring-password`   | The **Default keyring's** own password, one line, used nowhere else. Concealed field. See [The keyring opens by itself](#the-keyring-opens-by-itself). |
| `phone-unlock-key`   | The public key the iPhone button makes, one line. Optional: empty means no phone key. See [The phone button](#the-phone-button).                       |
| `grafana-token`      | The read-only Grafana token for `gcx`, one line. Concealed field. Optional. See [Cluster access and Grafana](#cluster-access-and-grafana).             |

The admin has passwordless `sudo`, so the password is for the desktop login (and the Proxmox console) only.

**The account password never reaches the Proxmox host, Terraform, its state, the cloud-init snippet or a command line.**
`keyring-password` is a different password and does reach the Proxmox host (see [The keyring opens by itself](#the-keyring-opens-by-itself)).
`grafana-token` takes the password's way to the guest and ends in its Default keyring (see [Cluster access and Grafana](#cluster-access-and-grafana)).

- The snippet on `pve-next` is world-readable, so it holds the user, the public keys and passwordless
  sudo with a **locked** password, and nothing else. Only `provision` reads the other values.
- `deploy` hands the password to Ansible through `runPlaybook`'s `secretVars`, which ansible-playbook gets in
  its environment rather than from a file. On the guest a `no_log` task hashes it with
  `openssl passwd -6 -salt <fixed> -stdin`, from stdin, and `ansible.builtin.user` stores the hash. The
  salt is fixed per VM, so a second run changes nothing and a new password in 1Password changes the hash.
  Both tasks run with pipelining, so Ansible does not write the password or the hash to its temporary
  files either, which a killed deploy would leave behind.
  `deploy` also unlocks the password when cloud-init has [locked it again](#resizing-rebuilding-removing).
- Scripts read values with `requireConfig`, which names the key and never the value. The tests assert
  that the password cannot reach Terraform, the snippet, Ansible variables or an error message.

SSH uses the operator key pinning of [`@ha/ssh-public-keys`](../../packages/ssh-public-keys/README.md):
one public identity per line of `firstmate-vm/public`, with `IdentitiesOnly` and a private agent socket that lists only that key and signs through your own agent, so your other agent keys and certificates are not offered for the VM (a key file your ssh configuration names for it may still be tried after the selected key, but never counts when `deploy` picks its key). Each key is tried on its own connection first and `deploy` opens one connection with the first that logs in and runs its commands and file transfers over it (a reconnect uses the same options and tries the selected key first), so a long list cannot use up the server's `MaxAuthTries`.
`deploy` authorizes every listed key for the admin user and `verify` fails when one is missing. cloud-init creates the
admin user once, so a key added later reaches a running VM through `yarn nx run firstmate-vm:deploy`, not through `provision`.

## Home Assistant config share

The Home Assistant project is a git repository that exists only on TrueNAS, in the `home-assistant-config`
SMB share (the live `/config` of Home Assistant, not the stale copy on the Synology). `deploy` mounts it at
`/mnt/home-assistant-config` at every boot, so the crew can work on it.

- **One `/etc/fstab` line**, type `cifs`, with `x-systemd.automount`, `_netdev`, `nofail` and
  `x-systemd.mount-timeout=30`: systemd mounts the share on first access, and a NAS that is down never holds the
  boot up. The mount is owned by the admin (`uid` and `gid` of the admin account) and uses SMB `vers=3.1.1`. The
  address is `truenas/ip`.
- **The login is in a root-only file**, `/etc/firstmate-vm/home-assistant-config.smb` (mode 0600, in a 0700
  folder), which the fstab line names, so the password is never in fstab, on a command line or in a log. `deploy`
  reads `firstmate-vm/truenas-username` and `firstmate-vm/truenas` and hands them to Ansible only through
  `runPlaybook`'s `secretVars`, the same way as the password. A `no_log` task writes the file when both
  arrive, with the `secret_file` module and pipelining, so the login travels to the guest inside the module,
  through SSH, and Ansible writes it to no temporary file on either computer, which a killed deploy would leave
  behind (the `copy` module would). With neither in 1Password and no file on the guest the play stops and names both fields; with a file
  already there it keeps it.
  Change the password in 1Password and run `deploy` again to rewrite the file.
- **A mounted share is never unmounted or remounted** by `deploy`. A changed option applies at the next boot (or
  when you unmount the share yourself).
- **No `mfsymlinks`.** The repository tracks no symlink: its git index, read from the live copy, held only
  regular files (mode 100644, none 120000). Add `mfsymlinks` to `ha_config_mount_options` in
  `src/deployment/vars/main.yml` if that ever changes.
- **The mount unit has no start limit** (a drop-in sets `StartLimitIntervalSec=0`). With systemd's default of
  five starts in ten seconds, a NAS that answers before SMB is up would put the automount out of action until
  the next restart; now the next access tries again. The mount point itself is created by systemd.
- The account needs to be able to edit the dataset: `apps/truenas` makes sure of that for the account in
  `firstmate-vm/truenas-username`.
- `verify` checks cifs-utils, the credentials file's owner and mode, the fstab line, the automount, that listing
  the folder mounts it as `cifs`, `.git`, `git rev-parse HEAD` as the admin, and that one probe file can be created
  and removed inside `.git`. It writes nothing to the working tree.
- Git on the share: the file mode of every file shows as the mount's (`file_mode` is the cifs default), so keep
  `core.filemode` false in the repository, as it is on the NAS.

## Desktop and access

- XFCE 4.18 on X11, with LightDM so the Proxmox console has a login on a real seat. LightDM logs the admin
  user into XFCE on that console at every boot (see [After a restart](#after-a-restart)). RDP is the second
  desktop: it works next to the console session. It has the keyring while the console session holds a
  private bus, as after a boot; after the console unlock in [After a restart](#after-a-restart) the console
  holds the shared bus and RDP does not (see the table below).
- **Daily use: xrdp on the loopback address, through an SSH tunnel.** xrdp listens on `127.0.0.1:3389`
  only, so the VM opens no port beyond SSH (key only, passwords refused):

  ```sh
  ssh -N -L 3389:localhost:3389 <username>@<ip>
  ```

  Then point an RDP client at `localhost:3389` and sign in with the admin account.

- **Break-glass: the Proxmox console** (`firstmate` in the web UI). It is a local seat, so it is the only
  place Infinitary's Secrets confirmation through polkit works. Through RDP or SSH the app treats the
  person as unconfirmed, and an enrolled Mac or phone has to approve instead.
- **Away from home: the same tunnel over Tailscale.** The VM joins the tailnet as `firstmate`, so the
  tunnel works from anywhere on the tailnet with the MagicDNS name (or the `100.x` address) in place of
  the LAN address. xrdp still listens on loopback only, so nothing new is exposed:

  ```sh
  ssh -N -L 3389:localhost:3389 <username>@firstmate
  ```

## Tailscale

`deploy` installs or upgrades Tailscale from its own apt repository for Ubuntu 24.04 and joins the tailnet with the
hostname `firstmate` ([`tasks/tailscale.yml`](src/deployment/tasks/tailscale.yml)).

- **Repository and key** are the ones tailscale.com's Ubuntu 24.04 instructions use:
  `https://pkgs.tailscale.com/stable/ubuntu` (`noble main`), signed by
  `https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg`. The key's SHA-256 is pinned in
  [`vars/main.yml`](src/deployment/vars/main.yml), like the Infinitary package, so a rotated key stops
  the deploy instead of being trusted unseen. To move the pin, change the checksum after checking the key
  against Tailscale's docs.
- **Automatic updates are enabled.** Tailscale can install stable updates and restart without a maintenance window.
  No Tailscale SSH, subnet routes or exit node are enabled. The daemon is enabled at boot.
- **The auth key** comes from 1Password through the configuration API, like the password. Add the field
  `tailscale-auth-key` to the `firstmate-vm` item (`op://home-ops/firstmate-vm/tailscale-auth-key`; the
  existing `tailscale/auth-key` is for the exit-node LXC and windows-dev and is not reused, so the two can
  differ in tags and be revoked separately). Generate it in the Tailscale admin console under Settings, Keys:
  **one-time use (not reusable)**, **pre-authorized** if device approval is on, **tag** it (for
  example `tag:firstmate`, which must exist in the tailnet policy), and a short expiry such as 1 day,
  since the key only matters for the first join. A tagged node has key expiry disabled; an untagged one
  would need re-authenticating in the console after the node key expires.
- **The key reaches `tailscale up` on its standard input.** The join task enables pipelining, a transport setting, and uses `no_log`, which keeps its task output out of Ansible's log. Ansible gets the key in the environment variable `TAILSCALE_AUTH_KEY`. If you stop the run during the join, the guest can still finish joining.
- **Idempotent.** When `tailscale status` says the node is `Running`, the join is skipped and the key is
  not needed or read by the play. A revoked or expired key does no harm. A later deploy can still
  upgrade the package or enable automatic updates. The field can be deleted after the first join. A fresh
  node without an auth key cannot join. If the daemon status is unsettled or a node key already exists while
  login is needed, the deploy stops rather than rejoining.
- `verify` checks that Tailscale is installed, `tailscaled` is active, and the node is `Running` with the
  tailnet name `firstmate` (a name collision would make it `firstmate-1`, which fails the check).

### Updating Tailscale without a full deploy

A crewmate runs `OP_VAULT=home-ops yarn nx run firstmate-vm:tailscale-update` from Andrew’s MacBook Pro, and only after
the captain says yes to that run.
It refreshes the signed Noble repository, upgrades only Tailscale, starts the daemon if needed and enables
automatic updates. It never joins a tailnet or reads an auth key. A current package is not reinstalled.
The update can interrupt tailnet connections, so drain crews before each run.

Before the window, the crew proves the non-tailnet path read-only; the captain only chooses the window, consents
and signs in where asked. From Andrew’s MacBook Pro, read the LAN address in `firstmate-vm/ip`, the
`firstmate-vm/username` value and the operator SSH identity, and set `VM_LAN_IP` and `VM_USER`. A private
address alone proves nothing, because a tailnet subnet route can carry it. Check the real path:

1. `route -n get "$VM_LAN_IP"` must name a physical interface (such as `en0`), not a Tailscale `utun`
   interface. If the route is missing or uses a tunnel, stop and fix access first.
2. `ssh -G "$VM_USER@$VM_LAN_IP"` must show `hostname` equal to `VM_LAN_IP` and no `proxyjump` or
   `proxycommand` line that leads through the tailnet.
3. `ssh "$VM_USER@$VM_LAN_IP" 'hostname; systemctl is-active tailscaled'` must print the VM's hostname and `active`.

Do not run the deploy as a connectivity test. If any step fails, use the Proxmox console as the fallback and
resolve access before the rollout. After an approved update, read `tailscale version`, `dpkg-query -W tailscale`,
`tailscale status` and `systemctl is-active tailscaled`, then check the first mate, a worker and a remote session.

The package write refuses to downgrade (`dpkg --refuse-downgrade`), so a newer version installed by Tailscale's own
automatic update, even one that lands during a run, is kept.

### Using RDP and the console together

**The rule: log in either way at any time, and log out (not just disconnect) of the one holding the
keyring when you want the other to have it.**

Both logins are the same Linux user, so both want the user's one D-Bus session bus
(`/run/user/<uid>/bus`). XFCE's session manager (`xfce4-session`) owns the name `org.xfce.SessionManager`
on that bus. A second `xfce4-session` on the same bus cannot get the name, quits at once with **exit
code 0 and no error**, and LightDM shows the greeter again: you type the right password and land back on
the login screen. A leftover RDP session (a disconnected one stays alive, which is what you want) caused
exactly that at the console.

`deploy` installs [`/etc/X11/Xsession.d/19firstmate-private-session-bus`](src/deployment/files/19firstmate-private-session-bus).
Both logins run it (the console through LightDM, RDP through xrdp's `startwm.sh`, both end in
`/etc/X11/Xsession`), before the snippet that picks the shared bus. When the shared bus already has a
session manager on it, the new session starts a bus of its own (`dbus-launch --exit-with-session`) and
says so in `~/.xsession-errors`. The automatic login at boot (`loginctl show-session <id> -p Service` says
`lightdm-autologin`) takes a private bus whether or not the shared one is taken, so that the daily RDP
login gets the shared bus. A bus address the login already inherited counts as unset when it is the shared
bus's own (pam_systemd can set it once linger starts the user manager at boot); any other address is kept.
Otherwise nothing changes.

| Case                                         | What happens                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| One session (RDP or manual console login)    | As before: the shared bus, the keyring, `systemd --user`.                                       |
| The automatic console login at boot          | Always a private bus, even alone, so the RDP login that follows keeps the shared bus.           |
| Automatic console login, then RDP            | Both work. RDP has the shared bus and the keyring. The console has a private bus.               |
| RDP up (even disconnected), then the console | Both work. The console gets a private bus. The RDP session keeps running and keeps the keyring. |
| Manual console login up, then RDP            | Both work. The RDP session gets a private bus.                                                  |
| The session holding the shared bus logs out  | The other session keeps its private bus. The next login gets the shared bus again.              |

Nothing ends a session: xrdp's `KillDisconnected` stays `false` (`verify` checks it), so an RDP
disconnect never stops Infinitary or agent work running in the desktop.

**What the session on the private bus does not have**, because both belong to the shared bus:

- **No Secret Service.** `gnome-keyring` serves one bus per user, the shared one. Programs that look for a
  keyring there (`gh auth`, `git` credential helpers, Infinitary's stored sign-ins) find none in the second
  session. Do real work in the first session.
- **No `systemd --user` D-Bus integration** (activation of user services over the bus). `systemctl --user`
  talks to systemd's own socket and should still work (not tried).
- **polkit works in both.** The authentication agent (`polkit-gnome`, autostarted by XFCE) registers with
  polkit on the system bus for its own login session, not on the session bus, so each session answers its
  own prompts (from how polkit-gnome and polkit work, not tried). The console is still the only _local_ seat.

It also keeps the sessions from overwriting each other's `DISPLAY` in the shared bus's activation
environment, which `dbus-update-activation-environment --systemd` otherwise does at every login.

**For Infinitary's Secrets confirmation at the console**, make the console the first session: log out of
RDP (Log Out in XFCE, not closing the RDP window), then log in at the console. Whether the confirmation
itself needs the Secret Service is not known here, so treat it as needed.

**If the console login loops** (password accepted, desktop gone at once, greeter again), a session is in
the way and the hook is missing or old (`verify` says so). From SSH or a text console (Ctrl+Alt+F3):

```sh
loginctl list-sessions                        # find the stale x11 session of your user
loginctl show-session c2 -p Service -p State  # Service=xrdp-sesman means an RDP session
sudo loginctl terminate-session c2            # ends that session and what runs in it
```

**Reconnecting over RDP.** xrdp reattaches a reconnect to the user's existing session under its default
policy, `Policy=Default` in `/etc/xrdp/sesman.ini` (Ubuntu 24.04 ships it and `deploy` does not change it):
one session per user and colour depth, whatever the window size or address. The size-dependent policies
(`UBD`, `UBDI`, `UBDC`) and the address-dependent ones (`UBI`, `UBDI`, `UBC`, `UBDC`) would open a second
desktop when a client's window changes size or address; `verify` fails if the file has one. A reconnect
that still opens a new desktop should show up as a second graphical session in `loginctl list-sessions`;
set `LogLevel=DEBUG` in `[Logging]` of `sesman.ini` and read the `session_get_bydata` lines in
`/var/log/xrdp-sesman.log` to see which of user, size, colour depth, type or address differed.

### Keyring and keyboard over RDP

**The login keyring.** LightDM's PAM file (`/etc/pam.d/lightdm`) has `pam_gnome_keyring.so` in its `auth`
and `session` stacks, so a console login unlocks the Login keyring with the typed password. Ubuntu 24.04's
`/etc/pam.d/xrdp-sesman` has neither (it only includes `common-*`), so over RDP the keyring prompt never
unlocked. `deploy` adds the same two lines LightDM has, after `@include common-auth` and
`@include common-session`:

```text
-auth    optional  pam_gnome_keyring.so
-session optional  pam_gnome_keyring.so auto_start
```

The password typed at the xrdp login screen is then handed to the Login keyring, as at the console. That opens the Login keyring only: the **Default keyring**, where Infinitary and the helper keep their items, is a separate keyring with its own password (see [After a restart](#after-a-restart)). A keyring
created under an **older password** stays locked until its password matches the account's: open Seahorse
(**Passwords and Keys**, installed by `deploy`), right-click **Login** and choose **Change Password**,
give the old password and then the current account password. The keyring is a per-user daemon, so the
session on the shared bus is the one that gets it (see above).

**The keyboard.** xrdp 0.9.24 (Ubuntu 24.04) builds the X11 keyboard from what the RDP client reports:
keyboard type, subtype and layout id. A Mac client reports subtype 3 (Macintosh), which makes xrdp pick the
X11 variant `us(mac)` for the session, while the login screen uses the key table of the layout id
(`/etc/xrdp/km-00000409.ini` for US). `deploy` pins all three in `/etc/xrdp/xrdp.ini`
(`xrdp.override_keyboard_type=0x04`, `..._subtype=0x01`, `xrdp.override_keylayout=0x00000409`, values in
[`vars/main.yml`](src/deployment/vars/main.yml)): a standard US PC keyboard whatever the client says. xrdp
documents these three as debugging options; they are the only way to fix what it assumes. Change them for
another layout.

Set the client to match: in **Windows App on the Mac**, menu **Connections > Keyboard Mode**, choose
**Unicode**. Then the Mac sends the character typed, and xrdp turns it into the key and Shift state of the
US layout itself, so a Mac keyboard whose scancodes do not line up with a PC's (ISO against ANSI swaps the
`` ` ``/`~` and `\`/`|` keys) still types `!`, `|` and `~`. If symbols are still wrong, try **Scancode**.
`/var/log/xrdp.log` records what the client sent (`xrdp_load_keyboard_layout: Keyboard information sent by
the RDP client, keyboard_type ... keyboard_subtype ... keylayout ...`) and what was overridden.

## After a restart

With nobody there, a restart ends with the admin user logged into XFCE on the console and Infinitary
running, with the Default keyring open. `deploy` sets this up (`tasks/autologin-boot.yml` and
`tasks/keyring-unlock.yml`); the first restart after a deploy brings the boot login
into effect, because `deploy` never restarts LightDM (that would end the console session and what runs in
it).

1. **LightDM logs the admin user in.** `/etc/lightdm/lightdm.conf.d/50-firstmate-autologin.conf` sets
   `autologin-user`, `autologin-user-timeout=0` and `autologin-session=xfce` in `[Seat:*]`. There is no
   screen lock.
2. **Linger is on** (`loginctl enable-linger`), so the admin's `systemd --user` manager runs from boot.
3. **Infinitary's own user service** (`com.getinfinitary.infinitary.run.service`, written by
   `infinitary start-at-boot`) starts with it. `deploy` leaves an already set-up guest alone: it runs
   `infinitary start-at-boot` only when the unit file is missing or the entry under `default.target.wants`
   is not a symlink to that same unit file (missing, a plain file, a hard link, a dangling link or a link to
   another file all count). The command restarts a running service, so a wrong link on a live guest does
   stop the first mate and every crewmate once, while it is repaired.
4. **The crew finds its tools at every start.** `deploy` gives that service its PATH, see
   [The crew's PATH](#the-crews-path).

`verify` checks the LightDM drop-in (the resolved `[Seat:*]` values name the admin, timeout 0 and `xfce`), linger,
the service (a working enabling link, enabled and active) and the hook, and prints an `INFO` line with the
console seat's sessions. A `lightdm-autologin` session there means the boot login worked; another service
after a manual login is not a fault. While Infinitary restarts, its service is not active, so `verify` asks for
that again, for about a minute, before the check fails. Service health is not desktop acceptance: after the first restart,
check that a real XFCE window opens on the display below (the RDP session is a second `xfce4-session`, so pick the one by session id, not the oldest).

**Testing native desktop applications.** Do not assume the console is `:0`: once linger starts at boot,
Infinitary's own Xvfb can claim `:0` before LightDM's X server does. Find the display of the XFCE session
on `seat0` and its X authority:

```sh
loginctl list-sessions --no-legend                  # the session of your user on seat0, its id is <id>
loginctl show-session <id> -p Display -p Service    # Display=:N, Service=lightdm-autologin after boot
for pid in $(pgrep -u "$USER" xfce4-session); do    # the xfce4-session that belongs to that session,
  tr '\0' '\n' < /proc/$pid/environ | grep -qx "XDG_SESSION_ID=<id>" &&   # not the RDP one
    tr '\0' '\n' < /proc/$pid/environ | grep -E '^(DISPLAY|XAUTHORITY)='
done
```

Run the application with those two values (`DISPLAY=:N XAUTHORITY=... <app>`). A crew shell does not have them: it inherits Infinitary's own hidden display (`DISPLAY=:1`, with `XAUTHORITY` in `~/.config/infinitary/display.auth`), where nobody sees a window, so a native test must set both values from the console session. On Dec 15, 2026 on the real VM, a window run with the console's values appeared on seat0, and one run with the inherited values did not.

### The keyring opens by itself

The automatic login has no password to hand to PAM, so it does not unlock the **Default keyring**, where
Infinitary, `gcx` and the `kubectl` helper keep their items. The keyring keeps its own password, and the
Proxmox host hands that password to the VM at every start:

1. `provision` reads `firstmate-vm/keyring-password` and writes it, base64 in a systemd credential string, to
   `/var/lib/firstmate-vm/keyring.smbios` on `pve-next` (owner root, mode 0600, in a 0700 folder). The
   `secret_file` module writes it, pipelined, so Ansible keeps no copy in its temporary files on either
   computer, which a killed `provision` would leave behind.
2. The VM's settings name that file, never the password: `args: -smbios type=11,path=...`. systemd in the
   guest reads it into the system credential `firstmate.keyring`, which only root can read.
3. The admin's user service [`firstmate-keyring.service`](src/deployment/files/firstmate-keyring.service)
   runs before Infinitary's and pipes the credential into
   [`unlock-keyring`](src/deployment/files/unlock-keyring). The password travels on standard input only.

If the host passes nothing, or the password no longer matches, the service fails, Infinitary still starts and
the keyring stays locked. `systemctl --user status firstmate-keyring.service` says what happened.

**Setting it up.**

1. Give the Default keyring its own password: in **Passwords and Keys**, right-click **Default Keyring** and
   choose **Change Password**. Save it in `firstmate-vm/keyring-password`.
2. Run `provision`, then `deploy`.
3. In the Proxmox web page, select `firstmate` and press **Reboot**. Terraform writes the new `args` line but
   never restarts the VM, and a restart from inside the VM does not pick the line up.
4. Run `verify`. If it fails at "the admin user has a password set", that Reboot also
   [locked the admin password](#resizing-rebuilding-removing): run `deploy` again.

**What this trusts.**

- Someone who takes a switched-off Proxmox host, or takes over a running one, can read the password.
- The VM's disk holds no copy of it, so a stolen disk or a restored backup alone stays locked.
- The admin has passwordless `sudo`, so a program running as the admin can read the password, not only the
  open keyring. That is why the password must be used nowhere else.
- A Proxmox snapshot that includes memory holds it. The nightly backup does not include memory.
- Only `root@pam` may set `args`, which is the account the provider already signs in with.
- While the VM's settings name the file, the VM does not start without it. A restore on another host needs
  the file (run `provision`), or that one `args` line removed.
- After changing the keyring's password, update 1Password and run `provision`, then stop and start the VM.

### The phone button

The backup when the keyring is locked anyway. `deploy` authorizes the key in `firstmate-vm/phone-unlock-key`
for the admin user as `restrict,command="/usr/local/bin/unlock-keyring"`: whatever a client with that key asks
for, the server runs `unlock-keyring` and nothing else, with no terminal or forwarding. It still needs the
keyring's password, sent on standard input. A wrong one costs 3 seconds; attempts on parallel connections are
not serialized. If the field is empty or missing, `deploy` removes any previously deployed phone key and ends
with a warning. `verify` reports on its own line that no phone key is set. It fails that check if a previously
deployed phone key remains or it cannot read `authorized_keys`. A failed 1Password read still stops both
commands. `deploy` also refuses a key that another line of `authorized_keys` already allows to do more.

On the iPhone (on the tailnet), in **Shortcuts**:

1. Make a shortcut named **Unlock firstmate-vm**.
2. Add **Ask for Input**, type Text, with the question `Keyring password`. What you type shows on the screen.
3. Add **Run Script Over SSH**: host `firstmate`, port 22, the admin user, authentication **SSH Key**,
   input **Provided Input**, script `unlock-keyring`.
4. Tap **SSH Key**, keep or choose ed25519, **Copy Public Key**, and save it in `firstmate-vm/phone-unlock-key`.
5. Add **Show Result** with **Shell Script Result**.
6. Run `deploy`.

Paste the password from 1Password each time; do not save it in the shortcut. The answer is one line, such as
`The keyring is open.` or `Still locked: that password did not open it.`

### At the console

If neither works, unlock at the Proxmox console. The automatic console desktop cannot show the **Default
keyring**: its session has no Secret Service, so **Passwords and Keys** cannot reach it. On Dec 16, 2026 the
steps below unlocked it on the VM, and the logs showed no second password prompt.
Do this with no RDP session open: a console sign-in made while one is open gets a private bus, and the keyring
does not appear.

1. Close **Passwords and Keys**, then choose **Log Out** from the desktop's Applications menu. Save any open
   work first.
2. At the login screen, sign in as the same user with the account password.
3. Open **Passwords and Keys** (Seahorse). **Default Keyring** appears in the list on the left after this
   sign-in. If it is still locked, select it and choose **Unlock**. If it asks for a password, type the
   Default keyring's own password, which differs from the account password.
4. Stay signed in. Closing the Proxmox tab does not log out.

Once the console is signed in this way it holds the shared bus, so an RDP login gets a private bus and cannot
reach the keyring (see the table in [Using RDP and the console together](#using-rdp-and-the-console-together)).
Nobody has tested the unlock over RDP.

While the keyring is locked, programs that want a secret from the Secret Service wait on an unlock prompt on
the desktop. `kubectl` and `gcx` fail fast instead, through the helper and the launcher (see
[Cluster access and Grafana](#cluster-access-and-grafana)). Infinitary and the crew otherwise keep working. The
Claude login is still a file, not a keyring item. Up to 0.8.19 the GitHub sign-in was a file too. 0.8.20 tries to
move it into Secrets when it starts and tries again later. If Secrets cannot store it, the file stays and keeps
working. Once the move has happened (its log says "github.com sign-in moved out of its file"), the GitHub sign-in
needs the keyring open as well, since on Linux Secrets keeps its key in the keyring.

Infinitary 0.8.18 shows no Unlock button for the keyring after a restart, so do not look for one in
**Settings > Secrets**. If Secrets then says **Recovery needed**, close Infinitary's window with ⌘W and click
Infinitary in the Dock to open it again. Do not quit the app: quitting stops the crew working on that Mac.
If it still says **Recovery needed**, leave **Start over** and **Restore** alone. Start over erases the stored
secrets; Restore replaces them from a backup and resets saved permissions and approved devices.

## Infinitary

The stable Ubuntu package from `infinitary-labs/infinitary-apps` is installed from the GitHub release,
pinned to a version and a SHA-256 in [`vars/main.yml`](src/deployment/vars/main.yml) (the digest the
release publishes). The package brings `git`, `xvfb`, `polkit`, `python3` and `libfuse2t64`, and the
play adds `gnome-keyring` as the Secret Service. `deploy` installs it only when it is absent or older than
the pinned version, so it never downgrades an app that updated itself. The [nightly update](#nightly-update)
moves the installed version on, so the pin only has to be a version that can update itself: 0.8.19 or
newer. To move the pin, change both values together.

If `deploy` replaces the package of a running Infinitary, the app starts again by itself within about a
minute. That restart cuts the steps that are running. The app's own update first waits up to 2 minutes for
them. Both stop the crew's background jobs, and the crew carries on afterwards.

Sign in to Infinitary and your AI accounts by hand after the first deploy.

### The crew's PATH

`deploy` sets the PATH that Infinitary's user service starts with
([`tasks/infinitary-path.yml`](src/deployment/tasks/infinitary-path.yml), `infinitary_path` in
[`vars/main.yml`](src/deployment/vars/main.yml)). It names the Nix profile, which holds `ansible-playbook`, and
the other folders of the admin's interactive zsh, in the same order.

Without it, a slow start hides those tools from the crew. At each start Infinitary asks two shells for their
PATH at the same time: the interactive zsh, and a login shell that is not interactive. It waits 3 seconds for the
interactive one. On a busy VM zsh can take longer, and Infinitary then uses the other answer until it stops. That
shell does not read `/etc/zsh/zshrc`, where the Nix installer adds its folders. Tests that need
`ansible-playbook` then fail and name it. The first start after a restart of the VM left that folder out on
Dec 27, 2026, when those tests still skipped.

With it, both answers hold the same folders. The order differs: the login shell puts `~/.local/bin`,
`~/.volta/bin` and `~/go/bin` ahead of the two Nix folders. If a program is in both groups, the crew gets the
one from the first group after a slow start.

The setting is a drop-in beside the unit, `com.getinfinitary.infinitary.run.service.d/firstmate-path.conf`, because
`infinitary start-at-boot` writes the unit itself. The tasks that set it have systemd read it and do not restart
Infinitary, so the running app takes it at its next start. Other parts of `deploy` can restart Infinitary: a new
package version (see [Infinitary](#infinitary)) and the repair of its boot link (see
[After a restart](#after-a-restart)).

Each start writes its id and its PATH to `$XDG_RUNTIME_DIR/firstmate-infinitary-path`. Until the running start has
the setting, `verify` fails with **the running Infinitary was started with the crew's tool folders on its PATH**.
To take it at once, pick a moment when a restart of the crew is fine, then run this in the guest:

```sh
systemctl --user restart com.getinfinitary.infinitary.run.service
```

Infinitary logs which shell answered at each start. To read the last five starts:

```sh
journalctl _COMM=infinitary -g 'children search' -n 5 --no-pager
```

`login path (interactive shell: timeout)` means that zsh was too slow. With the drop-in the crew still finds
its tools. If you add a folder to the PATH in devtools, add it to `infinitary_path` too.

### Nightly update

Every day at 11 PM Eastern time, daylight saving included, `infinitary-update.timer` starts
`infinitary-update.service`. Its script ([`infinitary-update`](src/deployment/files/infinitary-update)) asks
the running app to update itself, and the app does the rest:

1. The script starts Infinitary if it is stopped, then asks it to check for an update. If there is no newer
   version, the run ends and nothing else happens.
2. The script asks for the app's own update. The app starts no new steps and waits at most 2 minutes for the
   running ones. Then it cuts each step that still runs.
3. The app runs its package's own updater as root. That updater downloads the stable release, compares it
   with the published SHA-256, refuses a version that is not newer and installs it.
4. The app starts again and the crew carries on, also from a step that was cut. The restart stops the crew's
   background jobs. The VM, the desktop session and the keyring are not touched.
5. The script pushes the result to VictoriaMetrics.

A failed check or install is tried three times, five minutes apart, and a run ends after one hour at most.
Whatever happens, the last step starts Infinitary if it is stopped. The run takes plain stable versions only:
if the app offers an alpha, the run fails and installs nothing.

A [reviewed job](../../scripts/bin/home-ops-jobs.md#what-runs-on-firstmate) that changes a machine never starts when it
could still be running at 11 PM. The job launcher holds that hour too, and a test compares it with the timer.

- **Root rights.** The job has none. It runs as the admin user with `NoNewPrivileges`, so it cannot use
  `sudo`. The one root command is the app's call to
  `/opt/infinitary/resources/updater/infinitary-update stable <version>`. Root owns that file. The app runs it
  with `sudo -n`, which works here because the admin user has passwordless sudo.
- **It needs Infinitary's command.** The script uses `infinitary-axi api`, which acts as you in the app. The
  switch is under **Settings > Integrations**. If it is off, the run fails and `verify` fails too. When the app
  does not answer, for example because it restarts, `verify` asks again, for a few minutes at most, before that
  check fails.
- **Other services stay up.** Ubuntu's `needrestart` restarts services that use replaced files after each
  package install, xrdp among them. `/etc/needrestart/conf.d/infinitary-update.conf` makes it only list them
  while the job runs. Package installs at other times are not changed.
- **Failures are visible.** `InfinitaryUpdateFailed` fires when a run does not end on the newest stable
  version, and `InfinitaryUpdateMissed` when no run reported for 27 hours. Both send a push, see
  [Infinitary nightly update](../../deployments/base/alerting/README.md#infinitary-nightly-update).
- **`deploy` only enables the timer.** It never starts the service, because the service updates and restarts
  the app.

```sh
systemctl list-timers infinitary-update.timer       # the next and the last run
journalctl -u infinitary-update --since yesterday   # what the last run did
sudo systemctl start infinitary-update              # update now, as the timer does
sudo systemctl disable --now infinitary-update.timer   # stop the nightly updates until the next deploy
```

## Infinitary computers in Grafana

Grafana's **Infinitary computers** dashboard (uid `infinitary-computers`,
[`dashboards/infinitary-computers.json`](../../deployments/base/grafana/dashboards/infinitary-computers.json))
shows every computer that runs Infinitary work, this VM included. For each one it shows CPU, memory and startup
disk use, whether it is in reach and when it was last seen, its projects, and its working and waiting tasks.

Every minute `infinitary-computers.timer` runs [`infinitary-computers`](src/deployment/files/infinitary-computers)
as the admin user, with no root rights. It asks the running app, through `infinitary-axi api`, for three things
that it only reads: the computers' resources (twice, a few seconds apart, because a CPU figure needs two
moments), the device list and the open task board. It then pushes numbers to VictoriaMetrics.

- **What is sent.** Computer and project names, the id the app gives each paired computer, and numbers. No task
  title or key, no person's activity, no process name and no address.
- **Sampling rate.** It asks for the resources with no argument, so the app samples at its normal rate, every
  2 seconds. Infinitary 0.8.21 refuses the argument that asks for the slower rate.
- **A missing figure is not sent**, so it is never shown as 0. A computer that is asleep and one that is off
  the network both show as out of reach, with when they were last seen.
- **Tasks.** Each started, unfinished task counts once, on the computer that runs it. A task is working while a
  turn is starting or running, and waiting otherwise. A project counts on a computer while it has such a task there.
- **A new or renamed computer** appears within a minute, with no change here.
- **A failed read** fails the run, and the dashboard's **Last update** turns orange after 2 minutes and red
  after 3. Infinitary's command must be on, under **Settings > Integrations**.

To install it on the running guest without a deploy, run this from Andrew's MacBook Pro. It restarts nothing:

```sh
OP_VAULT=home-ops yarn nx run firstmate-vm:infinitary-computers
```

`deploy` applies the same tasks, and `verify` checks that the files are current, the timer is on and the last
run worked. On the guest:

```sh
systemctl list-timers infinitary-computers.timer     # the next and the last run
journalctl -u infinitary-computers --since -1h       # why a run failed
sudo systemctl disable --now infinitary-computers.timer   # stop sending until the next deploy
```

## Infinitary spend in Grafana

Infinitary's estimated spend and token counts reach Grafana's **Infinitary spend** dashboard (uid
`infinitary-spend`, [`dashboards/infinitary-spend.json`](../../deployments/base/grafana/dashboards/infinitary-spend.json))
by provider, model and token type. The path:

1. Infinitary's usage reporting connection posts OTLP/HTTP JSON to `http://127.0.0.1:4318` every ten
   minutes. It never retries and never sends a batch twice.
2. The OpenTelemetry Collector Contrib on this VM
   ([`tasks/otel-collector.yml`](src/deployment/tasks/otel-collector.yml), config
   [`templates/otelcol-contrib.yaml.j2`](src/deployment/templates/otelcol-contrib.yaml.j2)) keeps only
   `infinitary.cost.usage` and `gen_ai.client.token.usage`, removes `user.email`, accepts and drops traces
   and logs, and sends protobuf to the shared VictoriaMetrics' OpenTelemetry endpoint,
   `http://<observability_host>:<observability_port>/opentelemetry/v1/metrics`. The store reads protobuf
   only, which is why the Collector is there.
3. The dashboard reads the series. Each batch is a delta, so every panel adds the points of its window
   with `sum_over_time`; `rate` and `increase` would give wrong numbers. The default range is 30 days.

The Collector is the release's own `.deb`, pinned by version and SHA-256 in
[`vars/main.yml`](src/deployment/vars/main.yml) (`otelcol_version`, `otelcol_deb_sha256`), and runs as the
package's `otelcol-contrib.service` as the `otelcol-contrib` user. Both its listeners, `127.0.0.1:4318`
for Infinitary and `127.0.0.1:4319` for its own counters, are on the loopback address only. `deploy` unpacks the package into a root-only folder made for the run and removed after it, and checks the
config with the package's own `otelcol-contrib validate` before anything changes: when the config changes, and
again on every package change, so a new package that meets the same config bytes is checked too. The package
restarts the service itself as it installs, so a config it does not accept stops the deploy with the running
config and service untouched. The config is written before the package, whose own config listens on every address. A newer pin installs over the old one.

- **Each batch is sent once.** The exporter's retry and queue are off. A retry would add a second copy
  after a slow answer or a restart, and Infinitary would not know. A batch the store refuses is lost, and
  the receiver answers Infinitary with the error so its own warning shows.
- **Lost metric points are counted, not every loss.** The Collector pushes its own
  `otelcol_exporter_send_failed_metric_points` to the store through a second exporter, so a failed push of the
  counter is not counted as a lost send. The unit is a metric point (a cost point or a token point), not a
  report. The count lives in the Collector's memory: a restart before the next push can erase it, and while the
  store is down the counter cannot arrive either, so the dashboard's **Failed points** panels have a gap.
  The counter shows only after the first failure, so an empty panel means none reported. A gap in the spend
  panels is the other sign of a loss.
- **The email never leaves the VM.** `user.email` is removed from resources and points before the export.
  The dashboard has no per-person view.
- **Data starts at the first save.** Nothing is imported from before.

To start it, after a deploy and `verify` (run by you, never by an agent): in Infinitary open
**Settings > Intelligence**, add the usage reporting connection beside the cost limit, choose OTLP/HTTP, enter
`http://127.0.0.1:4318`, choose the standard format, leave prompts and replies off and add no headers, and save. Check it with `gcx`:

```sh
timeout 20 gcx metrics query 'count_over_time({"infinitary.cost.usage"}[1h])'
timeout 20 gcx metrics query 'sum(sum_over_time({"gen_ai.client.token.usage_sum"}[1h]))'
systemctl status otelcol-contrib                       # on the VM
journalctl -u otelcol-contrib --since "1 hour ago"     # a refused batch is logged here
```

`tests/test_otel_collector.py` runs the real Collector, with the config `deploy` writes, into a
VictoriaMetrics of the cluster's version in Docker, posts bodies in Infinitary 0.8.20's standard format
(copied from its source into `tests/fixtures/infinitary_usage.py`), and runs the dashboard's own queries over 30
days and a year. Metric and label names keep their dots in the store, so the queries quote them:
`{"infinitary.cost.usage"}`, `by ("gen_ai.provider.name")`.

### Spend by project and Control4 driver

The dashboard's **Projects and Control4 drivers** row reads what the home cost exporter writes to the same store:
`infinitary_attributed_cost_usd{project, driver, bucket_kind}` and the heartbeat
`infinitary_cost_export_confirmed_through_seconds`. One sample is one minute, timestamped at the minute's end.
`bucket_kind` is `regular`, or `late` for a cost posted after its minute was sealed. `project` is a listed project
key, `other`, `firstmate` or `unattributed` (cost with no task). Driver labels identify Control4 work in any
project, including Scratch: a single `driver:` tag gives its name, `shared` is separate, and no or multiple tags
are `unattributed`. Other work is `not_applicable`. A resent minute can sit in the store twice, so the panels
take one value per minute and label set, `max_over_time(...[1m])` inside a one-minute subquery, before they sum,
and count `regular` and `late` together.

- **Exporter confirmed through** and **Exporter lag** come from the heartbeat. The exporter seals a minute ten
  minutes after it ends, so a lag of ten to fifteen minutes is normal. A longer lag turns the stat orange, then
  red, and means the totals below are low, not that spend stopped. No heartbeat for a day reads "No heartbeat":
  the exporter is stopped, held or has never run.
- **Spend by project** covers the 7 days before the end of the dashboard's range. **Spend by Control4 driver**
  covers the selected range and its rows add to **Control4 spend in selected range**. Range figures start at
  7:00 PM EST on December 22, 2026; earlier spend is only in the all-time panels. Driver names were switched on at
  10:22 AM EST on December 27, 2026, and show from the first Control4 work after that. Between those times, COD
  spend stays unattributed and Scratch spend is not in the driver breakdown. Each minute keeps the label it had
  when exported.
- The separate **All-time spend by Control4 driver** uses current tags across the whole ledger, with Scratch,
  shared and unattributed included. Its rows add to **Control4 spend, all time**. Do not add this snapshot to
  the selected-range total. Unpriced calls are counted separately; every dollar figure is a list-price estimate,
  not a bill. The cost and unpriced-call panels read only the latest complete snapshot. They show no data after an
  hour without one; **All-time snapshot age** shows how old the latest snapshot is. A selected range can also
  show no snapshot for a few seconds just after a gap or a backfill, while the store makes the marker searchable.
- **Project spend, rolling 24 hours** has the same collapse over a 24-hour window at every point, and about one
  point a day on a year's range. It follows the dashboard's range, so its right edge lines up with the stats, and draws stacked
  bands with no outline.
- The exporter panels use the **victoriametrics-cost** data source ([`helm-release.yaml`](../../deployments/base/grafana/helm-release.yaml)),
  the same store with `nocache=1`, so a late cost posted into a window already drawn shows on the next read. The
  other panels keep the store's cache.

The rolling chart and both selected-range driver panels evaluate a one-minute subquery across the whole range.
They answer a year in the tests with the cluster's point and memory limits. Longer ranges can exceed the store's
point limit (about 763 days) and return an error rather than partial results.

The ExporterPanelsTests in `tests/test_otel_collector.py` write samples in that shape, with a resend of each, into a
VictoriaMetrics run with the cluster's query cache, point limit and memory limit, provision the dashboard and the
cost data source as the cluster does into a Grafana of its chart's version, and send each saved target through
Grafana's query API at fixed times, including the exact edges of the 7-day and 24-hour windows.

### Tasks and pull requests

The dashboard's **Tasks and pull requests** row reads three series the home cost exporter sends to the same store:
`infinitary_tasks_closed_total{project, reason}`, `infinitary_changes_merged_total{project, kind}` and the label-less
`infinitary_task_counts_complete_since_seconds`. The exporter sends a complete snapshot at every five-minute UTC grid
point: every series it has ever sent (a series that left the record keeps sending 0), then, only after the store accepted
those, one marker sample whose value is the record's origin, the Unix second of its first counted close or merge. A total
is the count at that moment, so the panels subtract the total at the start of their window from the total at its end:
`sum_over_time` would add the totals up, and `increase()` reads a total that drops after a deleted task as a counter
reset. A deletion inside the window lowers the count (a day's bar can be negative). Catch-up passes can leave several
samples with the same value at one grid point, so the queries never count samples, they only test that a marker is there.

The rule every panel applies at a point in time, floored to the grid (`$__from` and `$__to` are floored to 300 s):

- **Exact boundaries.** The total is the sum of the series' samples at exactly that grid point, a series with none counting
  0, and only where a marker is at that point. A snapshot with no series of a family is that family at zero (the marker is
  what says so). A series sample with no marker at its point is a snapshot still being written and is unknown. A range's
  start, every interior bar midnight and the end of a historical range are exact: an older snapshot is never borrowed, so
  a closure between two snapshots with nothing at the grid points between is not assigned to a range that starts or
  ends there.
- **Live tail.** Only when the end of a range is within 15 minutes of now (the newest marker trails now by 1 to 11
  minutes) and has no marker of its own, the newest marker up to 15 minutes before the point is read, and only if no
  series has a sample newer than it.
- A range that ends after now (Today, This week, This month and This year run to the end of the period) reads its end as
  now, so the live tail applies and later days of the chart stay empty slots.
- A point at or before the origin has a total of 0.
- Anything else is unknown, never 0. The stat then shows **Unavailable** and the bar is left out.

- **Tasks completed** counts the reasons `answered`, `finished`, `merged`, `landed`, `released` and `settled`, and leaves
  out `superseded` and the dropped reasons. **Pull requests merged** counts `kind="merged"`: tasks whose change
  Infinitary merged, one per task. It can differ a little from a GitHub count of merged pull requests: a task merged
  without a pull request (a local-only project or a direct commit) counts, a task that merged several pull requests
  counts once, and a pull request merged outside Infinitary does not count. Both stats cover the dashboard's range, from
  the `$__from` and `$__to` the browser puts into the query.
- **Tasks completed per day** and **Pull requests merged per day** are bars stacked by project. A bar is one day from its
  time to the next midnight, from the total at the midnight that ends it minus the total at the midnight that starts it.
  The panel allows 1000 points, so Grafana keeps a one-day step for any range the store holds (it keeps two years); with
  50 points it would draw weeks and a bar would skip the rest of each. Grafana puts the steps at midnight UTC for an
  absolute range and at midnight in the browser's offset for a relative one. The first bar is cut at the range's start and
  the last at its end (both edges use the stat's rule, also when the end falls exactly on a midnight), so over a range with
  no pause the bars and the legend total add up to the stat above them. The panels are bar charts (not time series): Grafana caps a time-series bar at 200 pixels, which hid a first bar clipped by the range's start on a short range. A bar chart gives every day one slot of the same width, so both partial days are drawn. A second, hidden query (`grid`, `vector(0)`) returns a row for every step so a day with no bar still takes an empty slot, and the two are joined on time. A range with no bar at all shows empty slots (the grid is a transparent numeric field hidden from the legend and tooltip, so Grafana has a numeric field to draw), and both queries stop before `$__to` so a range ending exactly at midnight has no slot for the day after it. Each slot is labelled with its start time in the browser's time zone, so an absolute range shows the UTC midnight (7 PM the evening before in New York) and a relative range the browser's midnight. A bar has a value, 0 when nothing closed, wherever both ends are known, and a day that deleted a task can read
  negative.
- **When snapshots are missing**, a pause leaves the totals inside it unknown. A stat whose start or end falls in a pause
  is **Unavailable** and the bars on either side of a missing midnight are left out. The stat over a range that
  contains a pause still includes what closed during it, because it is a difference of two known totals, so the bars add
  up to it only where the range holds no pause.
- **Before the record and after pruning**: a range that starts at or before the origin counts from zero. A range that
  starts after the origin where the store no longer holds a snapshot (an outage, or samples pruned after the store's two
  years) is **Unavailable**; the marker is what tells these apart, and expired samples are not restored.
- All four use the **victoriametrics** data source the picker selects, with the store's query cache. Each query names its
  selector and snapshot rule once with a `WITH` block. No subquery is involved, so a year costs one point a day.

The tests in `tests/test_otel_collector.py` (TaskPanelsTests, TaskPanelGapTests, the two Empty...FamilyTests and the two
LiveTail tests) write snapshots in that shape into a VictoriaMetrics run with the cluster's point and memory limits, each
sent twice as a catch-up leaves it. They state two rules and check them with independent expected values: an unknown
historical boundary never becomes a count, and the daily bars partition the stat wherever their ends are known. The
boundary cases are a dip in each family, every counted reason and kind next to the uncounted ones, projects absent before
they start, a nine-day pause, a day with no snapshot at a midnight, series with no marker (a snapshot still being
written), two snapshots 15 minutes apart with nothing between, a range ending exactly on a midnight, one ending on a midnight still being written, a family with no
series at all before its first count (both families in turn), a start before the origin that has its first bar from a
known zero, an origin older than the oldest snapshot (as after pruning), and a range ending now with a complete or an
unfinished newest snapshot. They provision the dashboard into Grafana and send each saved target through its query API,
filling `$__from` and `$__to` as the browser does. The negative controls (the saved queries with one defence taken out, a
wrong selector, `increase()`, counting samples, a borrowed older snapshot at a historical edge, a start decided by series
instead of by the marker) were run once against the final queries and the tests each broke are kept with the change's
evidence, not as permanent tests tied to the queries' wording. Reading a range end that falls exactly on a midnight as an interior midnight fails the live-midnight test, which pins the
query's now() to a minute after a midnight whose snapshot has not been written (a complete 23:55 snapshot and nothing at
midnight) and checks both charts and the stat. No pre-merge read of the live store counts as proof: the live
confirmation is made after merge from the computer the project's rules name.

**Known limits.** The newest snapshot up to 15 minutes old stands in for a range end within 15 minutes of now, so closes
made in those minutes show once the next marker arrives. The exporter does not restore samples the store has pruned.

The record's own totals have not been compared with these panels' queries for the first backfilled days, so those early
counts are unconfirmed. After a change to these queries, run each panel's saved expression in `gcx` for a fixed range
that covers the first backfilled days, and compare each stat with the record's own count for the same days from
Infinitary's published views (closed tasks by reason, and merge events, for those days, allowing for deletions).
The two must match; a stat equal to what the store holds shows only that the store agrees with itself, not that it
matches the record.

## devtools

`deploy` applies the personal-profile devtools by default (`devtools_enabled: true` in
[`vars/main.yml`](src/deployment/vars/main.yml)). Pass `--devtools=false` to skip it for one run, and the
[default Yarn](#yarn-and-the-full-test-run) with it; `verify` then reports the devtools profile as a **FAIL**,
because nothing recorded it.

The play clones `andrew-codes/devtools` over its public https URL into `~/developer/repos/devtools`,
fast-forwards it only when the checkout is clean, and runs `./setup.sh --profile personal` as the admin
user, with a 90 minute limit and a log at `~/.firstmate-vm/devtools-setup.log`
(`tail -f` it while `deploy` runs).

A checkout with local changes, untracked files included, is never pulled. `deploy` then runs the setup from the
commit that is there, and the devtools step ends with **devtools was NOT pulled**: it names that commit and how many
commits it is behind `main`, also when the setup fails. Commit and push those changes or discard them, and the next
`deploy` pulls again.

On Linux the setup is devtools' `setup/linux.sh`:

- It installs Determinate Nix itself, applies the standalone home-manager profile, then installs Chrome,
  Docker Engine and zsh with apt, and herdr, Claude Code and Codex as release binaries.
- It needs `sudo` without a terminal. The admin has passwordless `sudo`, so `sudo -n` works over Ansible's
  SSH session.
- It is a no-op on a second run, so `deploy` can be repeated. The login shell and the `docker` group take
  effect at the next login.
- It records the profile in `~/.config/devtools/profile`. `verify` checks that file says `personal`.

After the setup the play checks that these commands resolve on the PATH (`devtools_tools` in `vars/main.yml`,
kept in step with step 8 of `setup/linux.sh` and the Linux packages in devtools' `home.nix`): `rg fd fzf jq
nvim gh lazygit kubectl ~/go/bin/gcx terraform go volta node starship tmux herdr claude codex twg treehouse
no-mistakes google-chrome-stable docker zsh`. `gcx` goes by its path because the plain name is the
[launcher](#cluster-access-and-grafana) `deploy` puts in front of it.

Left for you in the guest either way (the same as on Windows): fill the empty secrets in `~/.env`, run
`twg login`, store the cluster token (see [Cluster access and Grafana](#cluster-access-and-grafana)), create
`~/.gitconfig.local` with the signing key and your author email. `gcx` gets its token from 1Password through
`deploy`.

## PowerShell

`deploy` installs PowerShell (`pwsh`) in the play for what the repository's tests need. Nothing on the VM
needs it to run. The tests of [`apps/gaming-pc`](../../apps/gaming-pc/README.md#tests) do, so the repository's full
test run cannot pass here without it. The tests of `resources/windows-dev` that need it are skipped when it is
missing, and run when it is there.

- **Repository and key** are Microsoft's own for Ubuntu 24.04: `https://packages.microsoft.com/ubuntu/24.04/prod`
  (`noble main`), signed by `https://packages.microsoft.com/keys/microsoft.asc`
  ([`tasks/powershell-repository.yml`](src/deployment/tasks/powershell-repository.yml)). The key's SHA-256 is
  pinned in [`vars/main.yml`](src/deployment/vars/main.yml), like Tailscale's, so a changed key stops the deploy
  instead of being trusted unseen. To move the pin, change the checksum after checking the key's fingerprint
  against Microsoft's docs.
- **Only PowerShell comes from it.** The repository also publishes `kubectl`, container tools and more.
  `/etc/apt/preferences.d/microsoft-prod.pref` refuses every package there except `powershell`.
- **The version is not pinned.** The first deploy installs the newest stable version and later ones leave it
  alone. `sudo apt upgrade` moves it on.
- **The install restarts no service.** After any package install Ubuntu's `needrestart` restarts the services
  that still run an outdated library, xrdp among them. [`tasks/powershell.yml`](src/deployment/tasks/powershell.yml)
  makes it only list them.
- **If Microsoft's repository is down,** the first deploy stops during PowerShell setup, before it installs kind.
  A later deploy can stop much earlier, at the base packages: the source is registered by then, and the refresh of
  the package lists fails when one source does. Run `deploy` again when the repository is back.
- `verify` runs `pwsh --version` as the admin user.

## Yarn and the full test run

devtools installs Volta, which runs `yarn` only after a default Yarn is set. `deploy` sets one for the admin user
([`tasks/yarn.yml`](src/deployment/tasks/yarn.yml)), in the same play as PowerShell.

- **In this repository the default's version does not matter.** `.yarnrc.yml` hands over to the Yarn release that
  the repository carries.
- **A default that is already there stays.** `deploy` installs the newest Yarn 4 only when Volta has no default. To
  change it, run `volta install yarn@<version>`.
- **It is set here and not in devtools,** because devtools also sets up the other computers.
- `verify` runs `yarn --version` as the admin user.

To run the repository's full test run on the VM:

```sh
yarn install
yarn run test/all
```

The checked-in `.yarn/cache` holds the macOS and the Linux packages, so `install` leaves it unchanged.

## kind for throwaway cluster checks

`deploy` installs kind in `/usr/local/bin` for the repository's throwaway Kubernetes checks, including
[`firstmate/verify/verify.sh`](../../infrastructure/base/firstmate/verify/verify.sh). It pins the Linux amd64
release by version and SHA-256 in [`vars/main.yml`](src/deployment/vars/main.yml), separate from devtools.
A repeat deploy leaves the matching binary in place. If a check cannot find kind, run `kind version` as the admin user.

The check script gives its cluster a separate kubeconfig. When creating a cluster by hand, use the
[throwaway kubeconfig instructions](#cluster-access-and-grafana) to keep the VM's kubeconfig untouched.

## Git LFS

`deploy` installs `git-lfs` in `/usr/local/bin` for the tests that push and clone a repository with LFS files
([`tasks/git-lfs.yml`](src/deployment/tasks/git-lfs.yml)). It takes the Linux amd64 binary from a Git LFS release,
with the version and SHA-256 pinned in [`vars/main.yml`](src/deployment/vars/main.yml).

- **To move the pin,** change the version and the checksum together. Take the checksum from the release's
  `sha256sums.asc` after you check its signature
  ([how](https://github.com/git-lfs/git-lfs#verifying-releases)). The next `deploy` replaces the installed version.
- **`deploy` does not run `git lfs install`.** That command turns LFS on in the admin user's Git configuration, for
  every repository. A repository that needs LFS turns it on for itself with `git lfs install --local`.
- `verify` runs `git-lfs version` as the admin user and expects the pinned version.

## rclone

The reviewed job `truenas:b2-restore` ([Home Ops jobs](../../scripts/bin/home-ops-jobs.md)) restores a file from the
offsite backup with rclone. `deploy` gets rclone from the public Nix cache, which signs it, and links
`~/.firstmate-vm/rclone` to it ([`tasks/rclone.yml`](src/deployment/tasks/rclone.yml)). The link keeps Nix's garbage
collection from removing it. rclone is not on `PATH`. `verify` does not check it: the job's launcher does before each run,
and stops with `TOOL=rclone` when that version is not there. The next `deploy` puts it back.

The version is pinned by its store path. To move it, change `rclone_store_path` in
[`vars/main.yml`](src/deployment/vars/main.yml) and `STORE_TOOLS` in
[`with-home-ops-secrets`](../../scripts/bin/with-home-ops-secrets) together. A test fails when they differ.

## Inotify limit for container tests

The guest allows each user 8192 inotify instances (`fs.inotify.max_user_instances`, `inotify_max_user_instances` in
[`vars/main.yml`](src/deployment/vars/main.yml)). The kernel default is 128, and that ran out on Dec 24, 2026: k3s in a
test container exited with `inotify_init: too many open files`.

- **Every running container takes one as root**, whatever is in it. Docker's `containerd-shim` holds it outside the
  container. The guest's own services take about 22 and one k3s about 28, so 128 is full at about 75 other containers.
- **k3s exits when almost none are left.** k3s v1.33.5 with 16 free stayed Ready and only logged `too many open files`.
  k3s v1.37.4 with 4 free kept exiting. A container that runs systemd takes about 12 before k3s starts in it.
- **A test run that is killed leaves its containers running** until the next one begins. Before runs removed what
  earlier ones left, 85 of them had piled up in three days.

`deploy` sets the limit with the same tasks as [`resources/k8s`](../k8s/README.md#kernel-limits). To raise it on the
running guest without a deploy, run this from Andrew's MacBook Pro. It takes effect at once, lasts across a restart and
restarts nothing:

```sh
OP_VAULT=home-ops yarn nx run firstmate-vm:kernel-limits
```

`verify` checks the live value and the file that restores it at boot, `/etc/sysctl.d/90-inotify.conf`. To read both
back without `verify`, run this on the guest. It needs no root:

```sh
sysctl -n fs.inotify.max_user_instances   # 8192
cat /etc/sysctl.d/90-inotify.conf         # fs.inotify.max_user_instances=8192
```

On POSIX, a home-ops test run that begins removes the containers, networks, volumes and temporary folders of every run
that has ended and the images it built, stops the processes it left, and touches nothing of a run still in progress
([`packages/test-leftovers/leftovers.py`](../../packages/test-leftovers/leftovers.py) says how). It finds what Docker
holds by the label `home-ops.test-run`, and a process by the run's temporary folder, `ho-test-...`, in its command line:

```sh
docker ps --all --filter label=home-ops.test-run --format '{{.Names}} {{.Label "home-ops.test-run"}} {{.Status}}'
docker image ls --all --filter label=home-ops.test-run
ps -ww -U "$USER" -o pid,lstart,args | grep '/ho-test-'
```

On native Windows, cleanup uses the run's Windows job object to identify processes, not paths in their command lines.

An image labelled `home-ops.test-run=kept` stays, because later runs use it again.

A container or image without the label is not removed, such as one another project made. Remove one by hand only when your
own run made it, by the ID that run recorded. Otherwise leave it alone and report it.

## Cluster access and Grafana

Crews on this VM do not run `kubectl` against the cluster. The [`cluster:status` job](../../scripts/bin/home-ops-jobs.md) reads pods, warning events and Flux state. A crew reads live metrics, logs and alert state with `gcx` ([AGENTS.md](../../AGENTS.md#troubleshooting-with-gcx)). The rest of this section describes how this VM's `kubectl` and `gcx` are set up.

On this VM, and only here, `kubectl` (and `flux`, `k9s`) reach the cluster as the `firstmate` service
account, and no cluster token sits on disk. `~/.kube/config` holds the API address, the cluster CA and a
`users[].user.exec` entry that runs `kubectl-keyring-credential`. The helper (installed by `deploy` to
`/usr/local/bin`, source in [`src/deployment/files`](src/deployment/files/kubectl-keyring-credential))
prints a `client.authentication.k8s.io/v1` `ExecCredential` whose token it reads from the GNOME keyring
item `service=kubernetes cluster=home-ops user=firstmate`. `secret-tool` comes from `libsecret-tools`,
which `deploy` installs.

The `firstmate` identity reads everything except Secret values and has three guarded writes: a Flux
reconcile, a rollout restart and an on-demand Velero backup. The ServiceAccount, its token Secret
`firstmate-token` in `default` and the admission policy live in the cluster repository, not here.

**The helper fails fast.** It asks the Secret Service for the item with `SearchItems` first, which answers
at once and says whether the item is locked. `secret-tool lookup` would try to unlock it and wait for a
prompt nobody answers. A locked keyring therefore fails within seconds with `the keyring is locked`; a
missing item fails with `no cluster token is stored`. Only the JSON goes to stdout; the token never
reaches stderr, a log or a file.

**After a restart the keyring opens by itself** (see [The keyring opens by itself](#the-keyring-opens-by-itself)).
If `kubectl` says it is locked, use [the phone button](#the-phone-button) or [the console](#at-the-console).

**`~/.kube/config` is read-only (mode 0400).** Plain `kubectl` needs `current-context: firstmate@home-ops`. Without it,
`kubectl` says `current-context is not set` or tries `localhost:8080`. `kind create cluster` adds its cluster to
the file and makes it the current context. `kind delete cluster` then removes it and leaves no current context.
On Dec 21, 2026 a test session made and deleted a kind cluster that way, without `--kubeconfig`. A read-only file
refuses those writes with `permission denied` and stays as it is. `kubectl config` is refused too when it would
change the file, such as `use-context` with another context. `use-context` with the context already current
changes nothing and succeeds.

- Give a throwaway cluster its own file, and pass that file to every command until the cluster is deleted:
  `kind create cluster --name <name> --kubeconfig <file>`, `kubectl --kubeconfig <file> ...` and
  `kind delete cluster --name <name> --kubeconfig <file>`. Or export `KUBECONFIG=<file>` in a subshell that runs
  all of them, so `kubectl` after the subshell uses `~/.kube/config` again.
- If `kind create cluster` stops at `~/.kube/config` with `permission denied`, the cluster still runs. Delete it
  with `kind delete cluster --name <name> --kubeconfig <file>`, which leaves `~/.kube/config` alone.
- If plain `kubectl` has no current context, set it back. The `trap` makes the file read-only again when the
  subshell ends, whether `use-context` worked or not. The command fails when `use-context` fails or when the file
  could not be made read-only again:

  ```sh
  (trap 'chmod 400 ~/.kube/config || exit 1' EXIT; chmod 600 ~/.kube/config && kubectl --kubeconfig ~/.kube/config config use-context firstmate@home-ops)
  ```

**Walk-through (once, from the Mac).** Run it in a terminal where `kubectl` uses your admin context, with
the VM's keyring unlocked and `deploy` already run (it installs `secret-tool` and the helper). The token
goes from the cluster to the keyring through a pipe; it is never shown, written to disk or put on a
command line. `~/.kube/config` is written with no secret in it, read-only, and replaces any file already
there. The new file is written under a temporary name first, so an interrupted run leaves the old file as it was
and can run again. Replace `andrew@firstmate` with the VM's SSH user and name.

```sh
(
set -e -o pipefail
kubectl auth whoami
kubectl -n default get serviceaccount firstmate
kubectl -n default get secret firstmate-token -o go-template='{{.data.token | base64decode}}' \
  | ssh andrew@firstmate 'export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus; secret-tool store --label="Kubernetes home-ops firstmate" service kubernetes cluster home-ops user firstmate'
SERVER=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
CA=$(kubectl -n default get secret firstmate-token -o jsonpath='{.data.ca\.crt}')
ssh andrew@firstmate 'mkdir -p ~/.kube && umask 077 && new=$(mktemp ~/.kube/config.XXXXXX) && trap "rm -f $new" EXIT && cat > "$new" && chmod 400 "$new" && mv -fT "$new" ~/.kube/config' <<EOF
apiVersion: v1
kind: Config
clusters:
  - name: home-ops
    cluster:
      server: $SERVER
      certificate-authority-data: $CA
users:
  - name: firstmate
    user:
      exec:
        apiVersion: client.authentication.k8s.io/v1
        command: kubectl-keyring-credential
        interactiveMode: Never
contexts:
  - name: firstmate@home-ops
    context:
      cluster: home-ops
      user: firstmate
      namespace: default
current-context: firstmate@home-ops
EOF
ssh andrew@firstmate 'export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus; ~/.nix-profile/bin/kubectl auth whoami && ~/.nix-profile/bin/kubectl -n velero get pods'
)
```

The first command must name your admin user. The last must name `system:serviceaccount:default:firstmate`
and list the Velero pods. The commands run in a subshell, so a failing step stops them without closing your terminal. The walk-through uses the Mac's admin context because the 1Password copy at
`k8s/config` is stored with escaped newlines, so `kubectl` cannot read it directly.

**Revoke.** Delete the Secret `firstmate-token` (`kubectl -n default delete secret firstmate-token` with
your admin context). Flux recreates it with a new token, the old one stops working at once, and you run the
`secret-tool store` step again. To cut this VM off without touching the cluster, delete the keyring item
(Seahorse, or `secret-tool clear service kubernetes cluster home-ops user firstmate`).

**gcx and Grafana.** `deploy` installs `gcx` through devtools (`go install` into `~/go/bin`), and in front of
it a launcher, `~/.local/bin/gcx` ([`templates/gcx.j2`](src/deployment/templates/gcx.j2)), which comes first
on the PATH. `gcx` looks for its own login in the **Login** keyring whenever there is one, and after a restart
nobody has typed the account password that opens it. So `deploy` keeps a read-only Grafana token in the
**Default** keyring, which [opens by itself](#the-keyring-opens-by-itself), as the item
`service=grafana cluster=home-ops user=firstmate`, and the launcher hands it to `gcx` for one run in
`GRAFANA_TOKEN`, with `GRAFANA_SERVER=https://grafana.smith-simms.family`.

- The launcher reads the item with `secret-tool search`, which answers at once, locked or not. Without a token
  it says so on stderr and runs `gcx` with its own login.
- It runs `gcx` without a display. With one, `gcx` waits with no deadline for an unlock prompt for the Login
  keyring, even with a token in its environment. Without one, a locked Login keyring fails at once with
  `Keychain locked`. `--open` cannot start a browser for the same reason.
- The token goes to this Grafana only. `gcx login` and `gcx signup`, `--context`, `--config`, and a
  `GRAFANA_*`, `GCX_CONTEXT` or `GCX_CONFIG` you set yourself all get `gcx` as it is, without the token.
- Plain `gcx` reads this Grafana even after `gcx config use-context` picks another context. Name another
  context with `--context`.
- In a folder with a `.gcx.yaml`, `gcx` itself refuses a token from its environment and says so
  (`environment credentials cannot be combined with an auto-discovered repository destination`). Run it
  from another folder.

`deploy` hands the token to Ansible only as a secret variable, and the task that stores it runs with
pipelining, so a deploy that is killed or loses power leaves no copy on the computer that ran it.

**Setting it up, and a new token.**

1. In Grafana (**Administration > Users and access > Service accounts**) open the service account
   `firstmate` (add it with role **Viewer** if it is missing) and choose **Add service account token**.
   Copy it.
2. Save it in `firstmate-vm/grafana-token`.
3. Run `deploy`, then `verify`. With the Default keyring locked or missing, `deploy` stores nothing and says
   so: open the keyring and run `deploy` again. An empty field leaves the keyring as it is.
4. Delete the account's older token in Grafana, if one is left. A token stored earlier with `gcx login`
   stays in the Login keyring until you remove it there, and `gcx` uses it only when the launcher has no
   token and that keyring is open.

To cut this VM off without touching Grafana, empty the field and delete the keyring item (Seahorse, or
`secret-tool clear service grafana cluster home-ops user firstmate`).

`verify` reports `secret-tool`, `kubectl-keyring-credential` and `gcx` as PASS or FAIL, prints an `INFO`
line when `~/.kube/config` does not exist yet, and FAILs when any user in that file holds anything besides
the `exec` helper (a `token`, `tokenFile`, `client-key-data`, `client-key`, `password` or `auth-provider`
puts a credential on disk and defeats the keyring). It also FAILs when the admin user cannot read the file,
when its current context is not `firstmate@home-ops` or its mode is not 0400, when the launcher is missing, differs
from the template or is not what plain `gcx` starts, and when `gcx api /api/org` does not read Grafana with
the token from the Default keyring.

## Growing the disk

`diskGiB` in [`scripts/vm.ts`](scripts/vm.ts) declares the system disk: 1024 GiB since Dec 27, 2026, 500 GiB before.
`provision` gives that size to a VM it creates. It never changes the disk of the VM that exists, and says so when the two
sizes differ. Growing that disk is a step of its own, run once after the declared size changed:

```sh
OP_VAULT=home-ops yarn nx run firstmate-vm:resize-disk
```

The VM that exists already has its 1024 GiB: it was grown on Dec 27, 2026 with the same three commands
(`qm disk resize`, `growpart`, `resize2fs`) by hand, because its disk was about to run full. `resize-disk` has nothing
to do on it until the declared size changes again.

[`resize-disk.yml`](src/provision/resize-disk.yml) grows the Proxmox disk, then the root partition and its ext4
filesystem through the QEMU guest agent. The VM keeps running with its data, and its last line says that no restart is
needed. **It cannot be undone:** nothing makes a Proxmox disk smaller. A run that was cut short is finished by running
it again, and a run after that changes nothing.

It checks everything first, and stops with the reason and `Nothing was changed.` unless:

- the host is `pve-next` and VM `30100` on it is the running `firstmate`, without a lock, whose guest calls itself
  `firstmate` too;
- `scsi0` is that VM's own volume on `local-lvm`, not larger than the declared size, and `/` in the guest is ext4 on
  the last partition of that disk;
- the newest finished backup on `pbs-nas` is at most 26 hours old, no `growpart` or `resize2fs` of an earlier run still
  works in the guest, the filesystem has recorded no errors and `growpart` can read the partition table;
- the thin pool would keep 150 GiB free if this VM filled the whole new disk. The run that finishes a cut-short one
  checks this again, because a grown thin disk reserves no space. If it stops there, free some space on `local-lvm`
  first. Until then the guest does not use the new space.

**`provision` cannot reach the disk.** For a VM that exists, [`provision.tf`](src/provision/provision.tf) tells the
provider to ignore `scsi0`, so it sends Proxmox no setting for that disk. A resize is safe before, during and after a
`provision`. The first `plan` with this setting shows an update of the VM, because the disk leaves the Terraform state.

**Growing waits for the guest.** `growpart` and `resize2fs` have no time limit, and each must say that it ended well
before the next step starts. When the run loses sight of one, it stops and says so. That command can still be at work in
the guest, and the next run changes nothing until it has ended. Both commands take one lock in the guest, so two runs
at the same time never change it together: the second one stops and says so.

**Login.** `resize-disk` and `provision` log in to `pve-next` with a key of `proxmox-ssh-key/public`, and only while it
answers with the host key saved in `pve-next/ssh-host-key`. They ask the SSH agent for a signature first, so approve the
1Password prompt when it appears.

**Room in the pool.** The disk is thin, so growing it takes no space by itself. On Dec 27, 2026 `local-lvm` had 923 of
1710 GiB free, and would keep about 350 GiB if firstmate filled 1024 GiB. All guests' disks on the pool then add up to
about 1770 GiB, 60 GiB more than it has: that runs out only if every guest fills its disk. `PVELocalLVMHigh` warns at
80% long before, and `provision` stops when the pool has less than 150 GiB free.

**Backups.** Backups made before stay as they are. Restoring one gives back the 500 GiB disk, and `resize-disk` grows
it again. The first backup after the growth reads the whole disk once instead of only what changed, so it takes longer,
but it stores only new data.

**Never run `provision` from a checkout older than this section.** It plans a disk of 500 GiB for the VM that exists
too, so the provider would detach the grown disk and start the VM's next boot from an empty one. Update the
clone first.

`verify` accepts a root filesystem of at least 90% of the declared size. After a later change of that size, it fails its
item for the system disk only when the filesystem is smaller than that. `provision` names every difference.

## Resizing, rebuilding, removing

- **Disk:** see [Growing the disk](#growing-the-disk).
- **Memory or CPU:** change `scripts/vm.ts`, then `plan` and `provision`, then press **Reboot** on the VM
  in Proxmox. Terraform never restarts it, so the change stays pending until then. A restart from inside the VM
  does not apply it. On `pve-next`, `qm pending 30100` lists what waits, and `qm set 30100 --revert <setting>`
  drops it. The balloon floor changes at once.
- **Address, gateway, nameserver or admin username:** these are cloud-init values, which the provider refuses to change
  without a restart: it would drop every other change of the run too. So when one differs on the VM, `provision` stops
  with an error that names it. It has then sent nothing to Proxmox and written nothing to the host. If the VM is right,
  correct the 1Password field. Otherwise make the change by hand:
  1. On `pve-next`, run `qm set 30100 --nameserver <server>`, `qm set 30100 --ipconfig0 ip=<address>/8,gw=<gateway>` or
     `qm set 30100 --ciuser <username>`.
  2. Change the 1Password field.
  3. For a username, run `provision`, which writes it to the VM's cloud-init file.
  4. Press **Reboot** on the VM in Proxmox. Until then the VM still uses the old value, although `plan` no longer names
     it. Do not run `provision` for a new address before the Reboot: it would wait 5 minutes for SSH on that address and
     fail. For a username, cloud-init now creates the new account and keeps the old one.
  5. Run `yarn nx run firstmate-vm:deploy`. It unlocks the admin password, as the next point says, and sets a new account's.

  The gateway and the nameserver come from 1Password fields that other projects share, so a change made for one of them
  stops `provision` here too. The error also names a search domain or a second address somebody set on the VM by hand,
  which this project never sets: `qm set 30100 --delete searchdomain` and a **Reboot** take it away.

- **EFI disk on another storage:** the provider moves the EFI disk back to `local-lvm` only while the VM is stopped.
  On a running VM it would leave the run's settings changes, such as memory, undone while the apply succeeds, so
  `provision` stops first with an error that names both storages, and sends nothing. Move it back by hand while the
  VM runs, then run `provision` again: on `pve-next`, `qm disk move 30100 efidisk0 local-lvm --delete 1`, or
  **Disk Action**, **Move Storage** on the EFI disk in Proxmox with **Delete source** ticked. A `provision` on a
  stopped VM moves it back itself and starts the VM.
- **After a change of the address, gateway, nameserver, key list (`firstmate-vm/public`) or
  [cloud-init template](src/provision/templates/cloud-init-user.yaml.j2):** cloud-init repeats its first-boot steps at
  the next **Reboot** in Proxmox. It locks the admin password, which the desktop and RDP need, and makes new SSH host
  keys. Any change of the template counts, even with the same keys and username, once `provision` has written the file
  to the host. Your SSH key still works: run `yarn nx run firstmate-vm:deploy` **after** the Reboot to unlock the password.
  A `deploy` before the Reboot does not help, because the Reboot locks the password again.
- **Rebuild:** `prevent_destroy` stops a plan that would destroy or replace the VM. Remove it by hand
  in `provision.tf`, deliberately, and restore it afterwards.
- **Another VM's state in this project's Terraform state:** `provision` and `plan` refuse to run. The state is the
  `firstmate-vm/terraform.tfstate` key of the shared bucket, so `clean/provision` does not clear it; find who wrote it.
- **Where the state is:** in the private Backblaze B2 bucket in the 1Password item `terraform-state`, not in the clone
  (see [`resources/k8s`](../k8s/README.md#terraform-state)). `provision` and `plan` read it through `terraform state pull`.

## Not verified

The VM is running. A full `deploy` ran on it on Dec 16 and Dec 17, 2026, and `verify` on Dec 16. The local tests
cover the scripts (jest), the host preparation, `resize-disk` and the verify play against stand-in commands (Python),
the Terraform against a mocked provider and `ansible-playbook --syntax-check`. These have not run on the real host or guest, or
nobody has recorded seeing them there:

- `resize-disk`: this VM was [grown by hand](#growing-the-disk) with the same three commands, so the playbook itself has
  not run on it.
- The login of `provision` and `resize-disk` with the saved host key.
- `provision` with the setting that keeps it off the disk of the VM that exists.
- Whether the host really has one NUMA node and 32 threads (`lscpu`, `numactl -H`), and the free space in
  the thin pool. `pve-prepare.yml` checks the pool.
- Tailscale: joining the real tailnet with the key on standard input, and the tunnel over the tailnet name.
  `deploy` installed Tailscale from the pinned repository on an Ubuntu 24.04 container and joined it to a
  local control server (Headscale).
- Infinitary on software rendering under xrdp.
- **Console and RDP together.** The bug and the fix are reproduced and checked in an Ubuntu 24.04 container
  (a second `xfce4-session` exits 0 in under a second on a shared bus; with the hook installed both run, each
  owning `org.xfce.SessionManager` on its own bus), not on this VM, LightDM or xrdp. That the console login
  through LightDM sources the hook is observed: the Dec 15 boot's X session log has the hook's message. That
  xrdp's `startwm.sh` sources it is read from Debian's `/etc/X11/Xsession`, not observed.
- **The keyring unlocking over RDP.** The PAM lines are the ones LightDM has, and xrdp's session setup
  passes the typed password on to PAM, but nobody has recorded an RDP login that unlocks the Login keyring.
  Whether Infinitary's Secrets confirmation needs the Secret Service, and so the first session, is not known.
- **The Default keyring steps on the guest.** The console steps in [After a restart](#after-a-restart) unlocked
  the Default keyring on the VM on Dec 16, 2026. Unlocking it over RDP, and reopening Infinitary's window after
  either unlock, have not been run on the VM.
- **The keyboard.** What a Mac Windows App reports (type, subtype, layout id) and why `!`, `|` and `~` came out
  wrong are not known: the work on the overrides ran no RDP client. The overrides follow xrdp 0.9.24's source,
  and Unicode mode's behaviour follows xrdp's `xrdp_wm_key_unicode` and Microsoft's description of **Keyboard
  Mode**. Treat the symbol keys as untested until you type them.
- The `Policy=Default` finding rests on the shipped `sesman.ini` and the xrdp source. Whether this VM's
  reconnects reattach has not been seen.
- **The keyring helper on the VM.** `kubectl-keyring-credential` is run against a throwaway gnome-keyring in an
  Ubuntu 24.04 container (unlocked, locked as after a restart with a display present, missing), and `kubectl
auth whoami` runs the README's own kubeconfig against a stand-in API server that accepts only the stored
  token (`tests/test_keyring_credential.py`). On the VM, `kubectl` reads the real cluster with the token from
  its keyring, and it stopped at once with the locked message when the keyring was locked. Not seen there: the
  helper's message for a missing token.
- **gcx after a restart.** The launcher and the deploy step ran with gcx 1.8.0 in an Ubuntu 24.04 container,
  with a throwaway Login and Default keyring, a display that a prompt could open on and two stand-in Grafana
  servers (`tests/test_gcx.py`). Seen on Dec 17, 2026: after the deploy that stored the real token on the guest
  (verify passed), `gcx` answered on `firstmate-vm` as the read-only Grafana service account, with no launcher
  warning. Not seen: `gcx` reading the real Grafana after a restart of `firstmate-vm`, since the VM has not
  restarted since that deploy.
- **The phone button, and a keyring password that no longer matches.** On Dec 17, 2026, after `provision`,
  `deploy` and a **Reboot** in Proxmox, the Default keyring opened at boot with nobody signed in, and `kubectl`
  read the cluster. The phone key's limits and a password that no longer matches ran only in containers and a
  throwaway VM. Not seen: the Shortcuts steps on an iPhone, and a later `provision` that leaves the `args` line in
  place on the real host.
- **Restart.** On Dec 15, 2026 the VM was restarted with the autologin drop-in, linger and the service in
  place. Seen on that boot: LightDM logged the admin user in at boot (a seat0 session with
  `Service=lightdm-autologin` and `Display=:0`), LightDM's X server kept `:0` and Infinitary's Xvfb was on `:1`,
  and the automatic login took its own private session bus (its X session log and the xfce4-session environment
  give the same bus address). On Dec 16, 2026 a logout led to the login screen, not to another automatic login,
  and a password sign-in followed. Not seen: `infinitary
start-at-boot` over SSH finding the user manager (it needs `XDG_RUNTIME_DIR`, which the SSH login's PAM
  sets). The hook's automatic-login case ran on the Dec 15 boot's real LightDM session. Not observed: its xrdp
  case was checked in an Ubuntu 24.04 container against a stand-in `loginctl`, not against a real xrdp login. The
  inherited shared address case was checked in tests only, not against an address pam_systemd set.
- **A nightly update that installs a release on the VM itself.** The first run there, on Dec 16, 2026, found no
  newer stable release and reported success; the keyring stayed unlocked and xrdp kept running. The 11 PM run on
  Dec 20, 2026 installed a release on the VM: Infinitary went from 0.8.19 to 0.8.20, the run finished in 46 seconds,
  and `infinitary_update_success` was 1. Infinitary stopped for the update and started again about 10 seconds
  later. The keyring daemon kept running, and the run did not restart xrdp. The Default keyring was read as
  unlocked on Dec 24, 2026. Nobody read it at 11 PM: that it was unlocked then is inferred from the app moving its
  GitHub sign-in into Secrets six seconds after the restart, which needs that keyring open. xrdp's log has no
  session between the Dec 17 boot and Dec 24, so no RDP session was open during the update. A restart of xrdp on
  Dec 24 came from a package install, not from the job. Not seen on the VM: an RDP session open during an update.
  Before Dec 20, the install, the restart and the keyring and xrdp across them ran only in Ubuntu 24.04 containers,
  with a scripted AI model, a throwaway keyring and a stand-in service.
- **The Collector on the VM.** Its tasks, config and verify checks run only against stand-in commands, and the
  Collector itself with the rendered config runs only in Docker (`tests/test_otel_collector.py`). Not seen: `deploy`
  installing the package on the VM, `verify` passing for it, and a real Infinitary batch arriving in the shared
  store. The first of those is after the first `deploy` that carries it, and the last after Usage reporting is saved.
- **The computers sender on the VM.** It has not run there. It ran under systemd in a container and against
  stand-in commands. The running app's device list and task board answers have not been seen: the tests build
  them from the app's source.
- **Two cases of `deploy`:** unlocking an admin password that cloud-init
  [locked](#resizing-rebuilding-removing), because the password was not locked when `deploy` last ran, and the
  message that names a [devtools](#devtools) checkout it left unpulled.
- Idle memory and CPU of the guest.
