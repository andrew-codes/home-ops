# firstmate-vm

The `firstmate` development VM on `pve-next`: Ubuntu 24.04 LTS with an XFCE desktop, 32 vCPUs
(CPU type `host`), up to 48 GiB of memory (ballooned down to 24 GiB under host pressure) and a
500 GiB thin disk. It runs [Infinitary](https://getinfinitary.com/) and is where the day-to-day
development happens, so it carries the QEMU guest agent, an admin account from 1Password and the
personal-profile devtools.

**Nothing here has been applied.** The VM does not exist, and an agent session must never create it
(see [AGENTS.md](AGENTS.md)). What the code and tests could not check is listed in
[Not verified](#not-verified).

## Run order

The host has 123.5 GiB of memory and two other big guests, so the order matters. `provision` stops
before it changes anything if the VM does not fit.

1. **Resize k8s-main** from 64 GiB to 24 GiB. It is its own change, see
   [`resources/k8s`](../k8s/README.md) and the memory budget below. It stops the cluster for a few
   minutes.
2. **Resize windows-dev** to a 32 GiB maximum (24 GiB minimum). It is a separate change and not part of
   this project.
3. Create the four 1Password items below (and the Tailscale auth key field, see [Tailscale](#tailscale)).
4. `OP_VAULT=home-ops nx run firstmate-vm:plan` shows what Terraform would create and changes nothing.
5. `OP_VAULT=home-ops nx run firstmate-vm:provision` creates the VM.
6. `OP_VAULT=home-ops nx run firstmate-vm:deploy` sets up the guest. Run it again at any time.
7. `OP_VAULT=home-ops nx run firstmate-vm:verify` prints PASS or FAIL per check.

| Target                            | What it does                                                                                                             | Changes something |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `plan`                            | `terraform init` and `terraform plan` only.                                                                              | No                |
| `provision`                       | Prepares the host, then Terraform plan and apply, then waits for the guest agent and SSH.                                | Yes               |
| `deploy`                          | Ansible over SSH as the admin user. Applies devtools too; pass `--devtools=false` to skip it for one run.                | Yes               |
| `verify`                          | Read-only checks over SSH. Exits non-zero when any check fails.                                                          | No                |
| `clean/provision`, `lint`, `test` | Drop the local Terraform state, check syntax and formatting, run the jest and Python tests. None of them touches a host. | Local only        |

## How it is built

It follows [`resources/k8s`](../k8s/README.md) and [`resources/windows-dev`](../windows-dev/README.md):
Ansible prepares the host, Terraform (Telmate `proxmox` provider, same pinned version, local state)
defines the VM, Ansible sets up the guest.

| Step | Tool      | File                                               | What it does                                                                                                                                                                        |
| ---- | --------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Ansible   | [`pve-prepare.yml`](src/provision/pve-prepare.yml) | Checks the guest id, the Ubuntu template, the memory budget and the thin pool, enables snippets, writes the cloud-init user-data snippet. Reads every other guest and changes none. |
| 2    | Terraform | [`provision.tf`](src/provision/provision.tf)       | Defines the one VM: q35, OVMF, `host` CPU, balloon, virtio disk and NIC, guest agent, cloud-init, `prevent_destroy`.                                                                |
| 3    | Ansible   | [`provision.yml`](src/provision/provision.yml)     | Waits for the guest agent to answer and for port 22.                                                                                                                                |
| 4    | Ansible   | [`deploy.yml`](src/deployment/deploy.yml)          | Guest agent, admin user (key, sudo, password hash), base packages, time zone, XFCE, LightDM, xrdp on loopback, Infinitary, then the [devtools](#devtools) step.                     |
| 5    | Ansible   | [`verify.yml`](src/deployment/verify.yml)          | PASS or FAIL for each item. It fails the run when any item fails.                                                                                                                   |

## The VM

| Setting           | Value                                                            | Why                                                                                                                              |
| ----------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| VM id, name       | `30100`, `firstmate`                                             | Outside the `1<ip>` (k8s-main) and `2<ip>` (containers) ranges, and next to windows-dev (`30000`).                               |
| Clone             | the Ubuntu 24.04 template (`proxmox/vm-template-id`), full clone | The template is only read. It is built by `resources/k8s`.                                                                       |
| CPU               | `host`, 1 socket x 32 cores, `units` 50                          | Every logical CPU on `pve-next`. Under contention k8s-main and windows-dev get twice firstmate's share; idle, it can use all 32. |
| Memory            | 49152 MiB (48 GiB) maximum, 24576 MiB (24 GiB) balloon floor     | See [Memory budget](#memory-budget).                                                                                             |
| Machine, firmware | `q35`, OVMF with a 4m EFI disk                                   | As asked. See [Not verified](#not-verified) for cloning a SeaBIOS template.                                                      |
| System disk       | 500 GiB on `local-lvm`, `scsi0`, virtio-scsi, discard, thin      | Only used blocks count. `pve-prepare.yml` stops when the pool has less than 150 GiB free.                                        |
| Network           | virtio on `vmbr0`, static address from cloud-init                | As k8s-main: `firstmate-vm/ip`, gateway `unifi/ip`.                                                                              |
| Display           | `virtio` VGA                                                     | A resizable Proxmox console.                                                                                                     |
| Start             | at node boot, order 5                                            | After k8s-main (3).                                                                                                              |
| Guard             | `prevent_destroy`                                                | A plan that would destroy the VM stops instead. Remove the line by hand, deliberately, to rebuild.                               |
| Backup            | in the nightly PBS job                                           | The job covers `--all` guests (`apps/pve`), so nothing excludes it. A 500 GiB VM with churny caches makes a heavy nightly job.   |

## Memory budget

`pve-next` has 123.5 GiB. The numbers come from Grafana: windows-dev is pinned at its configured memory
by GPU passthrough, the host takes about 6.3 GiB, the two containers about 5 GiB.

| Claim                           | GiB       |
| ------------------------------- | --------- |
| Host (Proxmox, QEMU, cache)     | 6.3       |
| Containers (pihole1, tailscale) | 5         |
| windows-dev (after its resize)  | 32        |
| k8s-main (after its resize)     | 24        |
| firstmate maximum               | 48        |
| **Total**                       | **115.3** |
| Slack against 123.5             | about 8   |

`pve-prepare.yml` is stricter on purpose: it adds the **configured maximum** of every running guest
(not the 6.3 GiB the host really takes), this VM's maximum and an 8 GiB reserve, and stops when the
sum is above the host's memory. It reads the guests live, so it holds before and after either resize.
With k8s-main still at 64 GiB or windows-dev still at 48 GiB it fails, names the numbers and
changes nothing.

- k8s-main uses about 6.8 GiB at the worst sustained moment (27 days of node and container
  metrics) and 21 GiB at the single worst working-set peak, so 24 GiB is generous. Its 64 GiB let the
  guest hoard host memory as page cache.
- 64 GiB for firstmate does not fit unless windows-dev drops to about 26 GiB. The maximum is a constant
  in [`scripts/vm.ts`](scripts/vm.ts), and `tests/test_deploy.py` keeps it equal to the
  `pve-prepare.yml` default.
- The balloon floor is what Proxmox squeezes the VM to when the host runs short.

## Admin account and 1Password

Create the item `firstmate-vm` in the vault `OP_VAULT` points to (`home-ops`) with these fields. The
rest is already there for k8s-main and windows-dev (`pve-next/host`, `pve-next/password`,
`proxmox/nameserver`, `proxmox/vm-template-id`, `unifi/ip`).

| Field                | Content                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ip`                 | The VM's static IPv4 address: free, outside the DHCP range, not `k8s/ip`.                                                                         |
| `username`           | The admin account. Lowercase letters, digits, `_` and `-`, starting with a letter or `_`, at most 31 characters, not `root`, `admin` or `ubuntu`. |
| `password`           | The account's password, one line. Concealed field.                                                                                                |
| `public`             | One SSH public key line (`ssh-ed25519 AAAA...`). The private half stays in the 1Password SSH agent.                                               |
| `tailscale-auth-key` | A Tailscale auth key, see [Tailscale](#tailscale). Optional once the node is on the tailnet.                                                      |

The admin has passwordless `sudo`, so the password is for the desktop login (and the Proxmox console) only.

**The password never reaches Terraform, its state, the cloud-init snippet or a command line.**

- The snippet on `pve-next` is world-readable, so it holds the user, the public key and passwordless
  sudo with a **locked** password, and nothing else. Only `provision` reads the other values.
- `deploy` hands the password to Ansible through `runPlaybook`'s private `secretVars` file (mode 0600 in a
  0700 directory, removed afterwards). On the guest a `no_log` task hashes it with
  `openssl passwd -6 -salt <fixed> -stdin`, from stdin, and `ansible.builtin.user` stores the hash. The
  salt is fixed per VM, so a second run changes nothing and a new password in 1Password changes the hash.
- Scripts read values with `requireConfig`, which names the key and never the value. The tests assert
  that the password cannot reach Terraform, the snippet, Ansible variables or an error message.

SSH uses the operator key pinning in [`scripts/operator-identity.ts`](scripts/operator-identity.ts):
only `firstmate-vm/public` is offered, and the agent holds the private half.

## Desktop and access

- XFCE 4.18 on X11, with LightDM so the Proxmox console has a login on a real seat.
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

`deploy` installs Tailscale from its own apt repository for Ubuntu 24.04 and joins the tailnet with the
hostname `firstmate` ([`tasks/tailscale.yml`](src/deployment/tasks/tailscale.yml)).

- **Repository and key** are the ones tailscale.com's Ubuntu 24.04 instructions use:
  `https://pkgs.tailscale.com/stable/ubuntu` (`noble main`), signed by
  `https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg`. The key's SHA-256 is pinned in
  [`vars/main.yml`](src/deployment/vars/main.yml), like the Infinitary package, so a rotated key stops
  the deploy instead of being trusted unseen. To move the pin, change the checksum after checking the key
  against Tailscale's docs.
- **Only the join is configured.** No Tailscale SSH (SSH keeps its own key-only rules), no subnet routes,
  no exit node, and DNS and every other setting keep Tailscale's defaults. The daemon is enabled at boot.
- **The auth key** comes from 1Password through the configuration API, like the password. Add the field
  `tailscale-auth-key` to the `firstmate-vm` item (`op://home-ops/firstmate-vm/tailscale-auth-key`; the
  existing `tailscale/auth-key` belongs to the exit-node LXC and is not reused, so the two can differ in
  tags and be revoked separately). Generate it in the Tailscale admin console under Settings, Keys:
  **one-time use (not reusable)**, **pre-authorized** if device approval is on, **tag** it (for
  example `tag:firstmate`, which must exist in the tailnet policy), and a short expiry such as 1 day,
  since the key only matters for the first join. A tagged node has key expiry disabled; an untagged one
  would need re-authenticating in the console after the node key expires.
- **The key never leaves the secret path.** It reaches the play through `runPlaybook`'s `secretVars`
  file, is written to a root-only 0600 file in a private temporary directory, handed to
  `tailscale up --auth-key=file:...` and the directory is removed straight after (also when the join
  fails). It is on no command line, in no log (`no_log: true`), not in Terraform or the cloud-init snippet.
- **Idempotent.** When `tailscale status` says the node is `Running`, the join is skipped and the key is
  not needed or read by the play, so a second deploy changes nothing and a revoked or expired key does no
  harm. The field can be deleted after the first join. If the node is not connected and the field is
  empty, the deploy stops with a message saying so.
- `verify` checks that Tailscale is installed, `tailscaled` is active, and the node is `Running` with the
  tailnet name `firstmate` (a name collision would make it `firstmate-1`, which fails the check).

## Infinitary

The stable Ubuntu package from `infinitary-labs/infinitary-apps` is installed from the GitHub release,
pinned to a version and a SHA-256 in [`vars/main.yml`](src/deployment/vars/main.yml) (the digest the
release publishes). The package brings `git`, `xvfb`, `polkit`, `python3` and `libfuse2t64`, and the
play adds `gnome-keyring` as the Secret Service. `deploy` installs it only when it is absent or older than
the pinned version, so it never downgrades an app that updated itself. To move the pin, change both
values together.

Sign in to Infinitary and your AI accounts by hand after the first deploy.

## devtools

`deploy` applies the personal-profile devtools by default (`devtools_enabled: true` in
[`vars/main.yml`](src/deployment/vars/main.yml)). Pass `--devtools=false` to skip it for one run;
`verify` then reports the devtools profile as a **FAIL**, because nothing recorded it.

The play clones `andrew-codes/devtools` over its public https URL into `~/developer/repos/devtools`,
fast-forwards it only when the checkout is clean, and runs `./setup.sh --profile personal` as the admin
user, with a 90 minute limit and a log at `~/.firstmate-vm/devtools-setup.log`
(`tail -f` it while `deploy` runs). On Linux that is devtools' `setup/linux.sh`:

- It installs Determinate Nix itself, applies the standalone home-manager profile, then installs Chrome,
  Docker Engine and zsh with apt, and herdr, Claude Code and Codex as release binaries.
- It needs `sudo` without a terminal. The admin has passwordless `sudo`, so `sudo -n` works over Ansible's
  SSH session.
- It is a no-op on a second run, so `deploy` can be repeated. The login shell and the `docker` group take
  effect at the next login.
- It records the profile in `~/.config/devtools/profile`. `verify` checks that file says `personal`.

After the setup the play checks that these commands resolve on the PATH (`devtools_tools` in `vars/main.yml`,
kept in step with step 8 of `setup/linux.sh` and the Linux packages in devtools' `home.nix`): `rg fd fzf jq
nvim gh lazygit kubectl terraform go volta node starship tmux herdr claude codex twg treehouse no-mistakes
google-chrome-stable docker zsh`.

Left for you in the guest either way (the same as on Windows): fill the empty secrets in `~/.env`, run
`twg login`, create `~/.gitconfig.local` with the signing key and your author email.

## Resizing, rebuilding, removing

- **Memory or CPU:** change `scripts/vm.ts`, then `plan` and `provision`. Proxmox applies a memory
  decrease on the next stop and start.
- **Rebuild:** `prevent_destroy` stops a plan that would destroy or replace the VM. Remove it by hand
  in `provision.tf`, deliberately, and restore it afterwards.
- **Another VM's state in this project's Terraform state:** `provision` and `plan` refuse to run. Run
  `nx run firstmate-vm:clean/provision` only if the VM does not exist yet.

## Not verified

Written and tested without Proxmox access. The local tests cover the scripts (jest), the host
preparation and the verify play against stand-in commands (Python), `ansible-playbook --syntax-check`
and `terraform validate`. These need the real host or guest and have not run:

- Cloning the SeaBIOS Ubuntu template into an OVMF VM with Telmate `3.0.2-rc10`. Ubuntu's cloud image has
  an EFI system partition and should boot. The fallback is SeaBIOS, as k8s-main uses.
- Whether the host really has one NUMA node and 32 threads (`lscpu`, `numactl -H`), and the free space in
  the thin pool. `pve-prepare.yml` checks the pool.
- Tailscale: the apt repository, the pinned key, `tailscale up --auth-key=file:...` joining the tailnet
  as `firstmate`, and the tunnel over the tailnet name. The join logic was run against a stand-in
  `tailscale` (connected, not connected, with and without a key), not a real tailnet.
- XFCE, xrdp, `xorgxrdp` and the GNOME keyring unlocking through PAM, and Infinitary on software
  rendering under xrdp.
- `deploy.yml` end to end on a real guest. Its tasks were checked by syntax and by reading; `verify.yml`
  and `pve-prepare.yml` were run against stand-ins.
- Idle memory and CPU of the guest, and the stop and start timing of the k8s-main resize.
