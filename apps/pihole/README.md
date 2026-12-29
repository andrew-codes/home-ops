# Pi-hole

Two Pi-hole v6 instances serve the household's DNS: Pi-hole 1 (`pihole/ip`) is an LXC on Proxmox (`pve-next`) and
Pi-hole 2 (`pihole2/ip`) is a container on the TrueNAS NAS, so losing `pve-next` does not take all DNS down. Provisioning Pi-hole 2 is
`yarn nx run pihole:provision-pihole2` ([`pihole:provision`](#pi-hole-1-terraform-piholeprovision) only makes a lost Pi-hole 1 again), configuration [`yarn nx run pihole:deploy`](#deploy-yarn-nx-run-piholedeploy), and the DNS records alone `yarn nx run pihole:dns-records`.

The Tailscale exit node LXC (`apps/tailscale`, 10.2.0.170, CT 20170 on node `pve-next`) resolves through both Pi-holes, so the phone
keeps DNS when one Pi-hole is down: tailscaled forwards exit node clients' DNS through the LXC's OS resolver. A freshly
provisioned exit node gets both resolvers from the `nameserver` variable, which `yarn nx run tailscale:provision` builds from
`pihole/ip` and `pihole2/ip`. Provision only creates a new container, so it cannot change the existing one. Change the
existing exit node in place, with the commands in [apps/tailscale/README.md](../tailscale/README.md#changing-the-resolvers-of-the-existing-exit-node).

The `nx` commands on this page read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops`
vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

## Deploy (`yarn nx run pihole:deploy`)

`yarn nx run pihole:deploy` runs [`src/deployment/index.yml`](src/deployment/index.yml) on both Pi-holes (`pihole/ip`, `pihole2/ip`), then `pihole:deploy-observability`. The play is safe to run against a live Pi-hole, because the household's DNS is the Pi-hole. It first looks at each host (pre-flight) and prints what it found:

| The host has                                                                           | The play                                                                                                                                                                |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Both the `pihole` and `pihole-FTL` commands (a working Pi-hole, even with FTL stopped) | **Never** runs `basic-install.sh`. Starts and enables `pihole-FTL` if it is not, then applies the settings below.                                                       |
| Neither command and no `/etc/pihole/pihole.toml` (a fresh host)                        | Writes `setupVars.conf`, runs the installer (`--unattended`, then `--reconfigure`), then applies the settings below. A `setupVars.conf` left by an old run is replaced. |
| One of the two commands, or `pihole.toml` without the commands (half installed)        | Stops with a message and changes nothing. Fix the host by hand, or run the [reinstall](#reinstall).                                                                     |

**The play deploys one Pi-hole at a time**, Pi-hole 1 first. It starts with the next one only when the first one gets an answer from an upstream DNS server. It asks for a made-up name under `example.com` and one under `iana.org`, and looks for a domain's DNSSEC signature, so an answer from Pi-hole's cache, block lists or custom DNS rules does not count. One signed answer is enough, so a custom rule or a block for one of the two domains does not stop the run. When both Pi-holes answer before the run, one of them keeps answering during it, and a run that breaks one leaves the other alone. The play does not look at the other Pi-hole first. When only one works, DNS is away for the second or so that each restart of it takes. The run also stops when the first Pi-hole cannot be reached. To deploy only the other one, run the [reinstall command](#reinstall) with its address and without `-e pihole_reinstall=true`. That leaves its home names as they are.

One run brings back everything a Pi-hole lost: the web port, the web password, the home names and the FTL settings. It reads each setting first and writes only what differs, so a second run on a working host changes almost nothing:

- The FTL settings in the table below. **A changed DNS setting makes FTL restart its resolver in process**, for about a second. FTL can drop a setting that is written during that restart. So the play works in rounds, until the settings file and the running Pi-hole both have every value. It fails, and names the setting, when one is still missing after 20 rounds.
- The web password (`pihole setpassword`, from `pihole/password`). The play signs in to the web interface with it and writes it only when Pi-hole refuses it, asks for none, or takes it only as its app password. The app password and the second factor stay as they are. The same sign-in reads the settings of the running Pi-hole. It works with Pi-hole's second factor on and with its CLI password off, and it never leaves the host, also when the host has a proxy set. The run's output never shows the password, and with Ansible's default settings no file gets it, because the play turns on pipelining. **Don't deploy to a live Pi-hole with `ANSIBLE_KEEP_REMOTE_FILES` (`keep_remote_files` in `ansible.cfg`) on.** That debug setting turns pipelining off again, also for this play, and leaves the password in a task file on the Pi-hole. The password is also on a command line for a moment: of `ansible-playbook` on the computer that deploys, and of `pihole setpassword` on the Pi-hole. Someone who can list the processes there can read it.
- A leftover `/etc/pihole/setupVars.conf` is deleted. Pi-hole's updater takes that file for a Pi-hole v5 to migrate, and resets every setting to its default. An installer run that failed leaves the file behind.
- The four block lists (`pihole_blocklists` in [`blocklists.yml`](src/deployment/blocklists.yml), which the [update](#update-yarn-nx-run-piholeupdate) uses too), added with `INSERT OR IGNORE`. **Gravity (`pihole -g`) runs only on a fresh install or when a list was added.** It builds the new lists beside the old ones and swaps them in with a reload, so DNS keeps answering. Pi-hole's own weekly cron job updates the lists otherwise.
- The allowlist (`pihole_allowlist`, exact domains Pi-hole must not block), added to the `domainlist` table with `INSERT OR IGNORE` as exact allow entries. A new entry needs no gravity run, only the reload below. Today it holds `oauth.posthog.com`, which the PostHog MCP signs in through; the block lists answered `0.0.0.0` for it until it was allowed. Add a domain only after seeing it blocked in the query log (`app_name:pihole-dns` in VictoriaLogs, look for `gravity blocked <domain>`).
- `pihole reloaddns` reloads the lists and flushes the cache without stopping the resolver. It runs only when the run changed something.
- OS packages: `apt update` and the five packages the play needs always; a full `apt upgrade` only on a fresh host (or `-e pihole_upgrade_os_packages=true`), because a full upgrade on a live DNS host can pull a kernel.

On a host that already has Pi-hole, the settings come before the OS packages. A Pi-hole that was reset can have no upstream DNS server, and its host can then not resolve the package mirrors.

| FTL setting           | Value                             | Why                                                                                                                                                                                                                                                                                                                |
| --------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `webserver.port`      | `80o,443os,[::]:80o,[::]:443os`   | Pi-hole's own default. Its migration moves the web interface to port 8080 when port 80 looks in use.                                                                                                                                                                                                               |
| `dns.upstreams`       | `pihole_dns_upstreams`            | Cloudflare and Google, so DNS works while one of the two is down.                                                                                                                                                                                                                                                  |
| `misc.dnsmasq_lines`  | has `all-servers`                 | Pi-hole asks all the upstreams at once and takes the first answer, so both companies see every lookup it forwards. Without it, Pi-hole stays with the server that answered last for up to 10 minutes or 1000 lookups, also when that server is down. The play adds this one line. Custom lines someone added stay. |
| `dns.rateLimit.count` | `0`                               | No limit. Pi-hole's default refuses every query of a client that sends more than 1000 in a minute.                                                                                                                                                                                                                 |
| `misc.etc_dnsmasq_d`  | `true`                            | Pi-hole also reads `/etc/dnsmasq.d`.                                                                                                                                                                                                                                                                               |
| `ntp.sync.active`     | `false`                           | Pi-hole does not set the clock of its host.                                                                                                                                                                                                                                                                        |
| `dns.hosts`           | the home names, from `deploy.ts`  | The records of [`src/dns-hosts.ts`](src/dns-hosts.ts) for `home-gateway/ip`. **It replaces the whole list**, so a record added by hand in the web interface goes. The run prints the list it replaces, as `(had [ ... ])`. When `home-gateway/ip` is missing or empty, the list stays as it is.                    |
| `dns.domain.name`     | only with `pihole_dns_domain` set | The host otherwise keeps its domain, `lan` by default. (`dns.domain` itself is a table that `pihole-FTL --config` cannot set.)                                                                                                                                                                                     |

Someone who changes one of these in the web interface loses that change at the next deploy. Change it in [`index.yml`](src/deployment/index.yml) instead. Every other Pi-hole setting stays as the host has it.

**The play never stops, disables or restarts `pihole-FTL`.** (The old play stopped and disabled it first, on every host, and a failed run left it that way: stopped across container restarts until someone enabled it by hand.) It makes `pihole-FTL` enabled and running as its first step on a host that has Pi-hole, so a host left stopped by an earlier failed run gets its DNS back at once, and again as its last step.

**If a step fails on a host that already had Pi-hole,** the play's rescue enables and starts `pihole-FTL`, checks the DNS port answers, and then fails with a message that says which step failed (for a step that loops, which setting and what its command printed on stderr) and whether `pihole-FTL` is running (`pihole-FTL was left enabled and running, and port 53 answers`). On a fresh host there was no DNS to protect, and the message says so.

### Installing on Debian 13 (trixie)

Pi-hole 2 is a Debian 13 container. The installer the play pins (`pihole_installer_version`, `v6.0.4`) asks `versions.pi-hole.net` which releases are supported, and the answer today is `Debian=11,12` (`dig +short TXT versions.pi-hole.net @ns1.pi-hole.net`). It stops with `Unsupported OS detected: Debian 13` and suggests `PIHOLE_SKIP_OS_CHECK=true`. Pi-hole's own [prerequisites](https://docs.pi-hole.net/main/prerequisites/#supported-operating-systems) say only that Debian is supported and that "Pi-hole only supports actively maintained versions". Debian 13 is the current stable release, but **v6.0.4 does not list it, so Pi-hole may not officially support it**. What Pi-hole's own source shows:

- Pi-hole removed the OS check from `basic-install.sh` in v6.1 (commit `40da3a40`, "Remove os_check from install script").
- Its CI tests Debian 13 since v6.2 (commit `ea274073`, `test/_debian_13.Dockerfile`; v6.6 is the latest release).
- The installer pinned here fetches the latest Pi-hole core and FTL itself, so the pin only picks `basic-install.sh`.

So the play passes `PIHOLE_SKIP_OS_CHECK=true` to the installer only when **all** of these hold: `pihole_skip_os_check` is true (`scripts/deploy.ts` sets it), the host is fresh (or a reinstall was asked for), and `/etc/os-release` says Debian 13. Without the variable, the pre-flight stops a fresh Debian 13 host with a message that names it, before anything is written. Any other OS keeps the installer's own check. Nothing changes on a host that already has Pi-hole.

**Recommendation: keep the `trixie` image and the skip.** The container exists and the installer's dependency step already succeeded on it (the captain's run); the check is the only thing in the way, and it is stale rather than a known incompatibility, because Pi-hole tests Debian 13. Bookworm is the alternative that needs no skip, because it is on the installer's supported list. To use it: delete the trixie container by hand (the container play never deletes an existing container; it only sets its disk quota and adds a NIC when it has none), then run the container play with `-e container_image_name=debian:bookworm:amd64:default` (see the [dry run command](#runbook), which takes the same `-e`) and `pihole_skip_os_check` stays unused. Move the pin to `v6.1` or later (`pihole_installer_version`) to drop the check without the skip; that has not been tried on a host.

### Reinstall

Reinstalling a live Pi-hole can fail and leave the host without DNS, so it is a manual decision for one host, and `deploy.ts` never asks for it. From the captain's machine:

```bash
ansible-playbook --inventory "<pihole ip>," -e pihole_reinstall=true -e pihole_skip_os_check=true \
  -e @<a vars file with pihole_password, deleted afterwards> \
  apps/pihole/src/deployment/index.yml
```

The current `setupVars.conf` is saved first as `setupVars.conf.<id>.<date>~`. If the installer fails, the rescue still leaves `pihole-FTL` running. Use it for a half installed host.

### Variables

| Variable                     | Default                             | Meaning                                                                                                        |
| ---------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `pihole_password`            | required (`pihole/password`)        | The web password.                                                                                              |
| `pihole_dns_upstreams`       | Cloudflare and Google               | The DNS servers Pi-hole forwards to, on a fresh install and after it.                                          |
| `pihole_dns_hosts`           | not set (`deploy.ts` sets it)       | The whole list of local DNS records, each `IP NAME`. Not set means that the host keeps its records.            |
| `pihole_reinstall`           | `false`                             | Run the installer on a host that already has Pi-hole (or is half installed). Never set by `deploy.ts`.         |
| `pihole_skip_os_check`       | `false` (`deploy.ts` sets true)     | Allows `PIHOLE_SKIP_OS_CHECK=true`, only for a fresh install on Debian 13.                                     |
| `pihole_upgrade_os_packages` | `false`                             | Full `apt upgrade` on a host that already has Pi-hole. A fresh host is always upgraded.                        |
| `pihole_dns_domain`          | not set (the host keeps its domain) | The value of `dns.domain.name`, applied when it differs. `''` means no local domain. Never set by `deploy.ts`. |
| `pihole_installer_version`   | `v6.0.4`                            | The `pi-hole/pi-hole` tag that provides `basic-install.sh`. The installer fetches the latest core and FTL.     |

### Recovering a host a failed run left without DNS

Run `yarn nx run pihole:deploy` again: on a host with the `pihole` and `pihole-FTL` commands its first step enables and starts `pihole-FTL`. By hand, on the host: `systemctl enable --now pihole-FTL`, then `dig @127.0.0.1 example.com`.

### Restoring a Pi-hole that lost its settings

A Pi-hole that lost its settings does not know the home names. Run `yarn nx run pihole:deploy`: it brings them back, and the other Pi-hole keeps answering DNS meanwhile.

Pi-hole's updater (`pihole -up`) migrates from a `setupVars.conf` when it finds one, so each deploy deletes that file.

Pi-hole keeps its last 15 settings files in `/etc/pihole/config_backups`. If a setting that this repo does not own is missing, compare `/etc/pihole/pihole.toml` with the last file from before the loss. If `webserver.headers` differs, leave the new value: the old one was only the default of v6.1, which Pi-hole had kept in the file, and the new default is stricter.

## DNS records alone (`yarn nx run pihole:dns-records`)

`yarn nx run pihole:dns-records` runs [`src/dns-records/index.yml`](src/dns-records/index.yml) on both Pi-holes. It writes the home names (`dns.hosts`) and nothing else. **It replaces the whole list**, and prints the previous one first.

Then it asks each running Pi-hole for its records, as the deploy does, and ends well only when they are exactly these. For that, the web interface of each Pi-hole must answer on the host itself, at `http://127.0.0.1` on port 80 (`pihole_web_port` in [`vars.yml`](src/deployment/vars.yml)), and accept `pihole/password`. When Pi-hole drops the change, the play writes it again. **Don't run it against a live Pi-hole with `ANSIBLE_KEEP_REMOTE_FILES` on**: as with the deploy, that debug setting leaves the web password in a task file on the Pi-hole. When the play fails, the message gives the reason:

- `the running Pi-hole does not take dns.hosts from pihole.toml`: the settings file has the records, but Pi-hole does not answer with them. Restart it on that host with `systemctl restart pihole-FTL`, and run the command again.
- `the web interface does not accept the configured password`, or `asks for no password`: the settings file has the records, but the play could not ask the running Pi-hole. It never writes the password. Run `yarn nx run pihole:deploy`, which sets the password and the records.
- `the web interface on port 80 does not give the running settings`: the web interface is off, or on another port, as after a reset. `yarn nx run pihole:deploy` sets the port too.

## Update (`yarn nx run pihole:update`)

`yarn nx run pihole:update` runs [`src/update/index.yml`](src/update/index.yml) on both Pi-holes. It runs Pi-hole's own updater (`pihole -up`), adds the same four block lists as the deploy, and downloads the lists again (`pihole -g`).

## Pi-hole 2 on TrueNAS

`yarn nx run pihole:provision-pihole2` runs the container play in
[`apps/truenas/src/containers`](../truenas/src/containers/index.yml) to create Pi-hole 2 on the NAS, then runs
`yarn nx run pihole:deploy`. The container play reads `truenas/ip`, `truenas/username`, `pihole2/ip`, `pihole2/nic`, `unifi/ip` and the SSH public keys. The
deploy also needs `pihole/ip`, `pihole/password`, `tailscale/subnet-routes` and `k8s/ip`, and reads `home-gateway/ip` when it is set.
It reads no Proxmox setting except the public key, and never runs Terraform.
Each of `proxmox/ssh-key/public`, `dev/ssh-key/public` and `home-assistant/ssh-key-public` holds one public key per line ([`@ha/ssh-public-keys`](../../packages/ssh-public-keys/README.md)); they are checked before anything is written, and a key two fields hold is authorized once. The play rewrites root's `authorized_keys` in the container's filesystem only while the container is stopped (a new one, or one you stopped), and leaves a running Pi-hole alone, so a key added later does not reach a running Pi-hole: add the line to `/root/.ssh/authorized_keys` there. Pi-hole 1 gets the same keys as one newline-joined Terraform string when its container is created; so add a later key in place there too.

Pi-hole 2 takes the address of the old Proxmox container (`pihole2/ip`), so nothing that points at it
changes: clients, the Tailscale exit node's resolvers, the vmagent scrape and probe jobs and the alerts all use that address.
`pihole:deploy`, `pihole:deploy-observability` and `pihole:dns-records` reach both Pi-holes over SSH by address, so they work
unchanged. There is no sync between the two: each deploy configures both from the same repo values, and both use the one
`pihole/password`.

The play reads the middleware first and writes only what is missing, like the other `apps/truenas` plays:

| Step                                                                 | Middleware call                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Check the host runs 27.0 or later                                    | `system.version`                                                                                  |
| Check the pool, the image and the network attachment exist           | `container.pool_choices`, `container.image.query_registry`, `container.device.nic_attach_choices` |
| Create the container (Debian, 4096 MiB, autostart on)                | `container.query`, `container.create` (a job, run with `midclt call --job`)                       |
| Cap its root dataset at 10 GiB (the old container's disk)            | `container.query` (`dataset`), then `zfs get` and `zfs set refquota` over SSH with sudo           |
| Attach one NIC to the network the Pi-holes live on                   | `container.device.query`, `container.device.create`                                               |
| Give the guest its static address, SSH keys and hostname, then start | `container.start`                                                                                 |

The container lives on the `fast` pool (`container_pool` in the play), in the dataset TrueNAS creates for it under the pool's hidden
`.truenas_containers` dataset. Check mode (`ansible-playbook --check`) runs every read and precondition and writes nothing.

### Settings

| Setting                                                                                                           | Where                                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `truenas/ip`, `truenas/username`                                                                                  | 1Password, the same as `apps/truenas`                   | The NAS and the user the play connects as. The user needs `sudo`, because writing the guest files needs root on the host.                                                                                                                                                                                                                                                                                                                |
| `pihole2/nic`                                                                                                     | 1Password, **required**, no default                     | The NAS bridge or interface the container attaches to. It must be on the same layer 2 network (and VLAN) as `pihole2/ip`. The play fails and lists what the NAS offers when it is empty or unknown.                                                                                                                                                                                                                                      |
| `pihole2/ip`                                                                                                      | 1Password                                               | The container's address. Same value as the old container.                                                                                                                                                                                                                                                                                                                                                                                |
| `unifi/ip`                                                                                                        | 1Password                                               | The gateway, as for Pi-hole 1.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `container_pool`, `container_image_name`, `container_image_version`, `container_memory_mib`, `container_disk_gib` | [`index.yml`](../truenas/src/containers/index.yml) vars | `fast`, `debian:trixie:amd64:default` (or `debian:bookworm:amd64:default`, see [Installing on Debian 13](#installing-on-debian-13-trixie)), `auto`, `4096`, `10`. The registry names an image `release:arch:variant` and versions it by build timestamp (for example `20261210_05:24`); `auto` takes the newest, or set a timestamp to pin one. The play fails and lists the Debian images the registry has when the image is not there. |

The old container had 3 cores and 1 GiB swap. The 27.0 API has no core count (only `cpuset`, which pins to named CPUs) and no
swap setting, so the container is not limited on either. Pi-hole needs neither.

**Network attachment.** A container shares the NAS's physical network only through an attachment, and the NAS has to be on the same layer 2
network as `pihole2/ip` for clients to reach it. The API offers two kinds, `BRIDGE` and `MACVLAN`. Prefer a bridge that the
NAS's own interface belongs to, so the NAS can also reach the container (a MACVLAN child cannot talk to its parent interface, so the
NAS itself could not resolve through Pi-hole 2, which matters only to the NAS). If the Pi-holes are on a VLAN, attach to the NAS's
VLAN interface or a bridge on it. The repo cannot tell which interface that is, so find it first, read-only:

```bash
ssh <truenas/username>@<truenas/ip> "midclt call container.device.nic_attach_choices; midclt call interface.query | python3 -m json.tool | grep -E '\"(name|type)\"|aliases'"
```

### Runbook

Do this from the captain's machine, not an agent session. Everything below writes to the live NAS, Proxmox or the Pi-holes.

Before step 1, in the terminal you run every `nx` command from: `export OP_VAULT=<vault>`, because the `nx` commands read the 1Password vault from `OP_VAULT` and stop without it. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see that vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

1. **Set `pihole2/nic`** in 1Password (see above), and check the NAS runs 27.0 (`yarn nx run truenas:upgrade-check`).
2. **Only if a Pi-hole 2 runs on Proxmox, stop it and stop it autostarting**, so the address is free. The old container was destroyed on 2026-12-15, so there is one only after a [rollback](#rollback). Run `pct stop <vmid>` on `pve-next` (the vmid is `pihole2/ip` without its first octet, dots removed), or press Stop in the web interface. Then run `pct set <vmid> --onboot 0` on `pve-next`. Without this, that container autostarts when `pve-next` reboots (or if anyone starts it), and it would share `pihole2/ip` with the NAS container: a duplicate address that takes out half of DNS. If the container on the NAS is still there from before the rollback, turn its autostart on again (`midclt call container.update <id> '{"autostart": true}'` on the NAS), because the rollback turned it off and the play never changes the settings of an existing container. Undo the rollback's monitoring change too. Pi-hole 1 now answers all DNS alone. The alerts are per Pi-hole, so `PiholeDnsNotAnswering` and `PiholeHostDown` for `pihole-2` fire (critical), and `PiholeWebApiNotAnswering` (warning) after 10 minutes once it has been down for 2 and 3 minutes; silence them in Alertmanager first, or expect them until step 4 finishes.
3. **Dry run (optional, read-only):** `ansible-playbook --check -i "<truenas/ip>," -e ansible_user=<user> -e container_name=pihole2 -e container_ip=<pihole2/ip> -e container_gateway=<unifi/ip> -e '{"container_ssh_keys":["<a public key>"]}' -e container_nic_attach=<nic> apps/truenas/src/containers/index.yml`.
4. **Provision and deploy:** `OP_VAULT=<vault> yarn nx run pihole:provision-pihole2`. It creates the container, waits for SSH, saves the container's new [host key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes), which it reads from the container's files on the NAS, and runs the [deploy](#deploy-yarn-nx-run-piholedeploy) on both Pi-holes: it installs Pi-hole on the fresh Pi-hole 2 and keeps the working Pi-hole 1 running (no installer, and `pihole-FTL` is not stopped). It also sets the home gateway names on both, when `home-gateway/ip` is set. Do not use `pihole:provision` for this, see below. To deploy again without provisioning: `yarn nx run pihole:deploy`. Before the first run, check Pi-hole 1 answers (`dig @<pihole/ip> example.com`).
5. **Check the home gateway names** on both Pi-holes: `yarn nx run pihole:list-dns-records` prints the same list from both and reports that they are identical. The names are `ha`, `grafana`, `zwave`, `ps`, `nas`, `synology`, `homebox` and `c4` under `smith-simms.family`. If `home-gateway/ip` was missing or empty during the deploy, set it and run [`yarn nx run pihole:dns-records`](#dns-records-alone-yarn-nx-run-piholedns-records), which writes only these records. Like the deploy, **it replaces the whole record list on each Pi-hole** and prints the previous list first.
6. **Verify DNS from a client** (replace `<pihole2/ip>`):
   ```bash
   dig @<pihole2/ip> example.com +short       # answers
   dig @<pihole2/ip> doubleclick.net +short   # blocked: 0.0.0.0 or empty
   dig @<pihole1/ip> example.com +short       # Pi-hole 1 still answers
   dig @<pihole2/ip> c4.smith-simms.family +short   # a gateway name, from Pi-hole 2 (Pi-hole 1 the same)
   ```
   Then check the `pihole-exporter`, `pihole-host`, `pihole-dns` and `pihole-web-api` targets are `up` for `pihole-2` and `probe_success{job="pihole-web-api"}` is 1 for it (a target can be up while the probe says the web API is down) in the vmagent targets page, the `Pi-hole` dashboard shows both, and `app_name:=pihole-FTL` lines for `hostname:pihole-2` arrive in VictoriaLogs. Run `yarn nx run pve:deploy-guest-observability` once, so the OS logs of Pi-hole 2 carry the `pihole-2` name (it reaches the guest by address, not through Proxmox).
7. **Failover test.** Stop the Pi-hole 1 container on `pve-next` and confirm a client resolves through Pi-hole 2 (`dig @<pihole2/ip> example.com`, and a phone or laptop with both resolvers still browses). The per-Pi-hole alerts for the stopped one will fire (as in step 2, including `PiholeWebApiNotAnswering` after 10 minutes); `ExitNodeDnsUnavailable` fires only if both are down. Start Pi-hole 1 again. Then the reverse: stop the Pi-hole 2 container in the NAS web interface (Containers) and confirm Pi-hole 1 alone answers, then start it.

### Pi-hole 1 Terraform (`pihole:provision`)

`yarn nx run pihole:provision --createPihole1=true` creates Pi-hole 1 with Terraform (`src/provision`), starts it, runs the
same Pi-hole 2 step as `provision-pihole2`, then deploys. Use it only when Pi-hole 1 is gone from `pve-next`: it applies only a
plan that creates Pi-hole 1, so once the state holds it again a second run stops and changes nothing. If a run made the
container and then stopped, run `pct start <vmid>` on `pve-next`, then `scripts/bin/save-host-key pihole`, then
`provision-pihole2`. **Without the option it stops before it reads anything**, because Pi-hole 1 there was restored from a PBS backup: the Terraform state (key
`pihole/terraform.tfstate` of the shared bucket) does not hold it, and Proxmox refuses a second container with its ID. For
Pi-hole 2 alone, run `provision-pihole2`. Do not import the restored container: Terraform then follows the old container id
and plans to replace the running container.

Before a run, the computer needs what [the Tailscale exit node](../tailscale/README.md) needs for pve-next: it trusts the
cluster's CA ([The Proxmox certificate](../../resources/k8s/README.md#the-proxmox-certificate)) and holds a key that logs in
as root there. The run checks the saved [host key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes) of
pve-next and of the NAS before it plans anything, and saves the new container's key, which it reads through pve-next.
When your SSH agent holds a key of `proxmox-ssh-key/public` (1Password), the run asks for its approval before it plans
anything. Terraform signs in with the `pve-next/host` and `pve-next/password` fields.

### Rollback

The old Pi-hole 2 container on Proxmox is gone: it was destroyed on 2026-12-15. There are two ways back.

**Only the container on the NAS is broken.** Make it again. First check Pi-hole 1 answers, because it serves all DNS alone until the new one is up: `dig @<pihole/ip> example.com +short`. Delete the container in the NAS web interface (Containers). Then run `yarn nx run pihole:provision-pihole2` and `yarn nx run pve:deploy-guest-observability`. Its settings come from this repo; the query history is lost.

**Pi-hole 2 has to leave the NAS.** Restore the old container from its last backup, made on 2026-12-14, onto `pve-next`. It holds Pi-hole as it was when the container was stopped on 2026-12-10. The vmid is `pihole2/ip` without its first octet, dots removed. Run the `pvesm` and `pct` commands as root on `pve-next`. Leave the container on the NAS running until step 4.

1. Check Pi-hole 1 answers, because it serves all DNS alone during the switch: `dig @<pihole/ip> example.com +short`.
2. Find the backup: `pvesm list pbs-nas --vmid <vmid>`. If the list is empty, the backups were removed and this way is closed: make the container on the NAS again instead.
3. Restore it: `pct restore <vmid> <backup> --storage local-lvm --onboot 0`, with the whole name from step 2 (`pbs-nas:backup/ct/...`). It stays stopped. If it fails, nothing has changed for DNS. The backups are encrypted, so the usual cause is the [key](../pve/README.md#restoring-guests-from-the-old-backups).
4. Stop the container on the NAS. Use the web interface (Containers), or on the NAS `midclt call container.query` for the id, then `midclt call --job container.stop <id>`. Go on only when it is stopped (`container.query` shows the state `STOPPED`), or two hosts share `pihole2/ip`.
5. Start the restored container: `pct start <vmid>`. Check it answers: `dig @<pihole2/ip> example.com +short`. If it does not, repeat the check for two minutes: a computer that just used the address still sends to the old container until its ARP entry expires.
   - If it answers, swap the autostart: `pct set <vmid> --onboot 1`, and on the NAS `midclt call container.update <id> '{"autostart": false}'` (or the web interface). With autostart still on, the NAS starts its container at its next boot, and two hosts share `pihole2/ip`.
   - If it still does not answer, run `pct stop <vmid>`, then start the container on the NAS again in the web interface, or with `midclt call container.start <id>`. No autostart setting has changed yet, so there is nothing else to put back.
6. Bring its settings up to date: `yarn nx run pihole:deploy` and `yarn nx run pve:deploy-guest-observability`.
7. Change the monitoring in this repo. Pi-hole 2's CPU comes from the NAS's container series, which have stopped: point `PiholeHighLoad` and the `Pi-hole` dashboard at Proxmox's `host="pihole2"` series, as for Pi-hole 1. Take the vmid out of the three backup rules in [`pbs-vmrules.yaml`](../../deployments/production/alerting/pbs-vmrules.yaml), or nothing alerts when a backup of the restored container fails. The address is the same, so the scrape jobs, probes and other alerts keep working.

Nothing in the repo deletes either container. Terraform does not manage the Proxmox one: `provision.tf` has a `removed` block with `destroy = false`, so an apply never stops or deletes it.

The Proxmox commands were run on a disposable Proxmox VE 9 host with a small test container, not on `pve-next`. The NAS commands come from the [TrueNAS 27.0 API reference](https://api.truenas.com/v27.0/api_methods_container.update.html) and were not run.

### The NAS rebooting takes Pi-hole 2 down

The container starts on boot (`autostart`), but while the NAS reboots (`yarn nx run truenas:upgrade`, a power cut) Pi-hole 2 does not answer for several minutes. Pi-hole 1 on `pve-next` answers alone meanwhile, so DNS stays up as long as `pve-next` does. Before an upgrade or planned reboot of either host, check the other Pi-hole answers (`dig @<other ip> example.com`), and never reboot both hosts at once. After the NAS is back, check `dig @<pihole2/ip> example.com` before touching `pve-next`. The NAS upgrade play does not check this for you.

### What was and was not confirmed

The API shape comes from the TrueNAS 27.0 API reference ([container.create](https://api.truenas.com/v27.0/api_methods_container.create.html), `container.device.*`, `container.pool_choices`, `container.image.query_registry`) and the [containers documentation](https://www.truenas.com/docs/scale/containers/containers/). **Nothing has run on the NAS, Proxmox or the Pi-holes** (agents may not). The play is exercised against a stand-in `midclt` in `yarn nx test truenas` and syntax-checked.

Confirmed from the documentation: `container.create` is a job that takes `name`, `pool`, `image {name, version}`, `memory` (MiB), `autostart`; a NIC is added with `container.device.create` and `{"dtype": "NIC", "type": "VIRTIO", "nic_attach": ...}`; `container.start` takes the container id; the image comes from `container.image.query_registry`, whose entries are `{name, versions: [{version}]}`; the play passes the matched entry's `name` and the chosen `version` to `container.create` unchanged. The image name and timestamp versions were confirmed against the real NAS registry output (`debian:trixie:amd64:default`). A NIC device takes the interface name from either list of `container.device.nic_attach_choices` (`BRIDGE` or `MACVLAN`) in `nic_attach`; the `type` field is the virtual controller (`VIRTIO`), not the attach kind.

Not confirmed on the host, so check these on the first run:

- That `systemd-networkd` is in the registry image (the image's own `eth0.network` DHCP file is confirmed, so it is). The image has no `sshd` (confirmed on the real NAS: no `/usr/sbin/sshd`), and probably no `python3` or `sudo`, so the play installs them (next item). If SSH still never comes up, the play times out waiting for port 22 (300 s), and the manual fallback below applies.
- The guest packages. The play installs `container_guest_packages` (`openssh-server`, `python3`, `sudo`, `ca-certificates`, `iproute2`) into the stopped guest root from the NAS host, before the first start, only when `/usr/sbin/sshd`, `/usr/bin/python3` or `/usr/bin/sudo` is missing (a rerun on a finished guest does nothing). `python3` is for Ansible's modules and fact gathering, `sudo` for the deploy's `become`, `iproute2` for network facts and the Pi-hole installer, `ca-certificates` for the https git clone and mirrors. It runs `apt-get` in a `chroot` of the mount point (through sudo) with `/dev` and `/proc` bind mounted, `DEBIAN_FRONTEND=noninteractive`, `--no-install-recommends`, and a temporary `policy-rc.d` that blocks any service start. The guest's `etc/resolv.conf` is usually Debian's symlink to `/run/systemd/resolve/stub-resolv.conf`, which dangles in a chroot; it is moved aside as it is, a plain file with the play's `container_dns` is written, `getent hosts deb.debian.org` must work in the chroot before apt runs, and the original link or file is moved back afterwards. A shell `trap` unmounts `/proc` and `/dev`, removes `policy-rc.d` and restores `resolv.conf` even when apt fails. The play then links `ssh.service` into `multi-user.target.wants` itself and fails with a message when `sshd`, `python3` or `sudo` is still missing. It refuses (and points here) when the guest's `/root` is not owned by host uid 0, because apt would write files the container's root does not own; it never runs against a running container, and check mode only reports what it would install. Not confirmed on the real NAS: that apt-get works end to end in this chroot, that the host's mirror access and the chroot's `/proc` bind mount behave, and that Debian trixie's `sshd_config` default (`PermitRootLogin prohibit-password`, so root logs in with the seeded key and not a password) applies unchanged. Rejected alternatives: a registry image that already ships `sshd` (the registry lists only `debian:bookworm`, `forky` and `trixie`, all `:amd64:default`), and cloud-init (the 27.0 API cannot pass cloud-init data).
- The guest files. The 27.0 API cannot run a command in the container or pass cloud-init data, so `tasks/guest.yml` writes `/etc/systemd/network/00-home-ops-static.network`, `/root/.ssh/authorized_keys` and `/etc/hostname` into the stopped container's root dataset from the host, with the owner of the guest's `/root` directory as it appears on the host (read with `stat`, never assumed; with the default idmap on the real NAS it is `0:0`). TrueNAS calls the `.truenas_containers` datasets internal, so this depends on the dataset layout. It looks for `etc/os-release` at the dataset's mount point (confirmed layout) and under `rootfs/` and fails with a message when neither has it. It only writes while the container is `STOPPED` and never into a running one.
- The container's dataset is internal (for example `fast/.truenas_containers/containers/pihole2`, mounted at `/mnt/.truenas_containers/fast/containers/pihole2`), and `pool.dataset.query` returns nothing for it on 27.0.0 (confirmed on the real NAS). The play takes the dataset name from `container.query`, reads `refquota` and `mountpoint` with `zfs get -H -p`, and sets the cap with `zfs set refquota=<bytes>` (only when it differs), both through sudo. It does not call `pool.dataset.update` on the internal dataset. The guest root is directly at the mount point (confirmed on the real NAS, no `rootfs/` subdirectory, files owned by `root:root`); the play still also accepts a `rootfs/` subdirectory.
- That `ansible_virtualization_type` is `lxc` in the guest, which the OS-log forwarding in `apps/pve` uses to switch off the `imklog` module. If not, `imklog` logs a permission error on start; it does not stop anything.
- Whether `PIHOLE_INTERFACE` is `eth0` in the guest. The deploy now uses the guest's default interface.

The deploy play ran against real Pi-holes in throwaway Debian containers (core v6.7, FTL v6.9.1): a Pi-hole that its own updater had reset, one put to Pi-hole's defaults, a second run, both Pi-holes put to defaults and asked for names during the deploy, one with a second factor and one without the CLI password, custom dnsmasq lines, and Cloudflare's servers out of reach. In them `pihole-FTL --config <key>` prints the bare value of a leaf key, which is what the play compares. For a table it prints `key = value` lines, and the play accepts that form too. Not confirmed on the household's Pi-holes: that `/usr/local/bin` is on the `PATH` of the SSH session (the play adds it), and that the v6.0.4 installer finishes on Debian 13 after the OS check is skipped (its dependency step did).

**Manual fallback** when the host cannot seed the guest: in the NAS web interface open Containers, Pi-hole 2, Shell, and give the guest the address `pihole2/ip`, the gateway, and `/root/.ssh/authorized_keys` with the public keys of `proxmox/ssh-key/public`, `dev/ssh-key/public` and `home-assistant/ssh-key-public`; enable `ssh`; then run `yarn nx run pihole:deploy`. When only the packages are the problem, install them by hand in the same shell: `apt-get update && apt-get install -y openssh-server python3 sudo ca-certificates iproute2` (the container needs working DNS first), then `systemctl enable --now ssh`. Run the play with `-e container_seed_guest=false` so it only creates the container and NIC.

## Observability

Everything lands in Grafana through the cluster's VictoriaMetrics and VictoriaLogs. The `Pi-hole` dashboard
(`deployments/base/grafana/dashboards/pihole.json`, uid `pihole`) shows both instances: whether each answers DNS, queries per
second, blocked share, query types, upstreams, top clients, each Pi-hole's own CPU and memory, and the FTL log.

```text
Pi-hole API  <-- pihole-exporter (in cluster) <-- vmagent job pihole-exporter --+
Pi-hole DNS  <-- blackbox exporter (in cluster) <-- vmagent job pihole-dns -----+--> VictoriaMetrics --> Grafana, vmalert
Pi-hole API  <-- blackbox exporter (in cluster) <-- vmagent job pihole-web-api -+
Pi-hole host: node_exporter :9100 <------------- vmagent job pihole-host -------+
Pi-hole host: pihole.log, FTL.log -- rsyslog imfile --> NodePort 30514 --> VictoriaLogs --> Grafana (Logs, Pi-hole)
```

Every series carries a `pihole` label (`pihole-1`, `pihole-2`), the same name the logs carry as `hostname`.

| Signal                                                                                                             | Source                                                                               | Configured in                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Queries, blocked share, query types, replies, upstreams, top clients, FTL blocking status                          | [pihole-exporter](https://github.com/eko/pihole-exporter) reading the Pi-hole v6 API | `deployments/base/pihole-monitoring/pihole-exporter.yaml`                                                                   |
| DNS answered (`probe_success`) and answer time (`probe_duration_seconds`)                                          | blackbox exporter asking each Pi-hole for `example.com` from the cluster             | `deployments/base/pihole-monitoring/blackbox-exporter.yaml`                                                                 |
| Web API answered (`probe_success`, job `pihole-web-api`): a request to `http://<ip>/api/auth` that gets 200 or 401 | blackbox exporter, module `pihole_web_api`, from the cluster                         | `deployments/base/pihole-monitoring/blackbox-exporter.yaml`                                                                 |
| Memory, disk, network                                                                                              | `prometheus-node-exporter` on each Pi-hole host                                      | `src/observability/index.yml`                                                                                               |
| Own CPU in cores and time waiting for CPU                                                                          | Proxmox (Pi-hole 1) and TrueNAS (Pi-hole 2), through their metrics export            | the dashboard panels and `PiholeHighLoad`, see the paragraph below                                                          |
| `pihole.log` (query log, app `pihole-dns`) and `FTL.log` (app `pihole-FTL`)                                        | rsyslog `imfile` on each Pi-hole host                                                | `src/observability/templates/pihole-logs-rsyslog.conf.j2`                                                                   |
| The hosts' OS logs                                                                                                 | rsyslog, see [Proxmox guests](../pve/README.md#proxmox-guests)                       | `apps/pve`                                                                                                                  |
| Scrape and probe jobs                                                                                              | vmagent                                                                              | `deployments/production/metrics/pihole-scrape.yaml`                                                                         |
| Alerts                                                                                                             | vmalert                                                                              | `deployments/production/alerting/pihole-vmrules.yaml`, [alerting README](../../deployments/base/alerting/README.md#pi-hole) |

The exporter keeps its last values when a Pi-hole stops answering its API, so "is it down" always comes from the DNS probe
and the host scrape, never from the exporter's own series. The exporter does not read memory or disk, which is why the
hosts run node_exporter (its CPU, load and pressure series show the host, so CPU comes from the hypervisor, below).

**CPU is not read from node_exporter.** In these containers its `node_load*`, `node_cpu_*` and `node_pressure_*` series show the
hypervisor's CPU, so they report whatever else runs on the host (Pi-hole 1 looked overloaded because a Windows VM next to it
was busy). The dashboard's CPU used, CPU used over time and Waiting for CPU panels and the `PiholeHighLoad` alert read the
container's own use instead: Proxmox's `system_cpu`, `system_cpus` and `system_pressurecpusome` for `host="pihole1"`, and the
NAS's `cgroup_lxc_<id>.cpu.user`, `.cpu.system` and `.cpu_some_pressure.some_10` series for Pi-hole 2, matched by pattern because the
container id is in the series name. Pi-hole 2 is never read from Proxmox: the `host="pihole2"` series there are the old
container's, which was destroyed on 2026-12-15. Neither source has a `pihole` label, so each query adds it. Pi-hole 2's series are averaged over five
minutes and not wrapped in a subquery, which reads about five times too low.

`pihole.log` has one line per query, so it is the biggest log stream here (VictoriaLogs keeps 14 days, capped at 40 GiB, see
the [logs README](../../deployments/base/logs/README.md#retention-and-disk)). The log lines are forwarded through their own
rsyslog ruleset, so they do not also fill `/var/log/syslog` on the Pi-hole.

### One-time setup

1. **Seal the credentials** (the captain, signed in to 1Password). The exporter and the vmagent jobs read the `pihole`
   (`ip`, `password`) and `pihole2` (`ip`) secrets, from 1Password `pihole/ip`, `pihole/password` and `pihole2/ip`, which are
   in the sealed list of `packages/configuration-1password`.
   If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
   `unset OP_SERVICE_ACCOUNT_TOKEN` first.

   ```bash
   OP_VAULT=home-ops yarn nx g @ha/secrets:seal production
   ```

   This reseals every secret in the list. It writes `infrastructure/production/secrets/pihole-sealed.yaml` and
   `pihole2-sealed.yaml` and adds them to that directory's `kustomization.yaml`. Commit the two new files and the
   kustomization change. Both Pi-holes use the one web password, the same one `deploy.ts` sets.

2. **Deploy to the hosts.** `yarn nx run pihole:deploy-observability` installs `prometheus-node-exporter` (and masks the ipmitool timer of its collectors, which fails in these containers) and the rsyslog
   forwarding of the two log files on both Pi-holes. It does not touch Pi-hole's configuration or need its password, and
   it is safe to run again. `yarn nx run pihole:deploy` runs it as its last step. The Pi-hole hosts' OS logs need
   `yarn nx run pve:deploy-guest-observability` to have run once, which sets the `pihole-1` and `pihole-2` host names the log
   files reuse.
3. **Restart vmagent** (delete its pod in the `default` namespace and let the Deployment recreate it)
   after the secrets exist. vmagent reads `PIHOLE_1_IP` and `PIHOLE_2_IP` from its environment at startup, and the secret
   references are optional, so a pod started before the secrets existed has no addresses and its `pihole-host` scrape and DNS and web probe jobs drop their targets.
4. **Check** the `pihole-exporter`, `pihole-host`, `pihole-dns` and `pihole-web-api` targets are `up` in the vmagent targets page, `probe_success` is 1 for both Pi-holes in the
   `pihole-web-api` and `pihole-dns` jobs (a target is `up` even when the probe says the Pi-hole's web API or DNS is down), the
   `Pi-hole` dashboard fills, and `app_name:=pihole-FTL` returns lines in Explore on the `victorialogs` data source.

Port 9100 on each Pi-hole is open to the LAN (node_exporter's default). The Pi-hole API on port 80 is read with the
Pi-hole web password, which the exporter holds only in its pod environment.

### Tests

`yarn nx test pihole` runs Jest for the DNS records, the deploy play (`src/__tests__/deployment.test.ts` runs the real `src/deployment/index.yml` against stand-in `pihole`, `pihole-FTL`, `systemctl`, `sqlite3` and installer commands: the installer is not run on a host that has Pi-hole, a Pi-hole that lost any combination of its settings has them all back after one run, `pihole-FTL` is left running when a step fails, a fresh Debian 13 host needs the skip variable; it also runs the real DNS records play, which must fail when the running Pi-hole misses the write, and the real update play; needs `ansible-playbook`) and, through `scripts/test-rules.sh`, the `vmalert-tool` tests for the alert
rules in `tests/pihole-rules.test.yaml`, and, through `scripts/test-scrape.sh`, the `pihole-host` and `pihole-dns` jobs in vmagent
with each Pi-hole's address set, unset and empty, which must scrape or probe only a set address (both need Docker). `yarn nx lint pihole` checks every playbook's syntax.

## Phone-approved service status

`pihole:phone-status` is the default job of the protected launcher, which also runs other jobs.
[scripts/bin/home-ops-jobs.md](../../scripts/bin/home-ops-jobs.md) has its arguments, receipt and
rules. A crew runs it on firstmate, and never on Andrew's MacBook Pro.

After the SSH setup below, start it through Infinitary Secrets:

```sh
scripts/bin/with-home-ops-secrets --revision <full-commit-id> --receipt <absolute-receipt-path>
```

The command takes no program as an argument. A one-time approval gives the
launcher a read-only copy of every file an argument names, and a copied program
cannot run. The launcher finds what it runs at these locations instead, never on
`PATH`:

| Program                                                       | Location                                     |
| ------------------------------------------------------------- | -------------------------------------------- |
| Node 26.15.1                                                  | `~/.volta/tools/image/node/26.15.1/bin/node` |
| `git`, `python3`, `ssh`, `ssh-add`, `ssh-agent`, `ssh-keygen` | `/usr/bin`                                   |
| `op` on macOS                                                 | `/opt/homebrew/bin/op`                       |
| `op` on Linux (firstmate)                                     | `~/.nix-profile/bin/op`                      |

Each program, and every folder and link on the way to it, must belong to root or
you and must not be writable by group or others. There are two exceptions: a folder
in `/opt/homebrew` on macOS that the `admin` group may write, as Homebrew
installs its folders (admins can already replace `op` with `sudo`), and `/nix/store`,
which root owns and whose sticky bit stops its build users replacing what is in it.
A link must stay under `/usr`, `/opt/homebrew` or, for a Nix profile program,
`/nix/store`, and Node must not be a link. The launcher searches no `PATH`, and
the Nx target runs `/usr/bin/python3`.

Put Node 26.15.1 in place once, before the first protected run. This downloads it
and leaves your default Node version as it is:

```sh
volta fetch node@26.15.1
```

The job reads `pihole/ip` and the `pihole-phone-ssh` item's `host-key`, `public key` and
`private key` fields from `home-ops`. It keeps the private key out of files and passes it to a
short-lived OpenSSH agent through standard input. The SSH client uses the pinned host key and the
dedicated identity. It runs only `/usr/bin/systemctl is-active --quiet pihole-FTL`.

Match any run's receipt with Infinitary's record of the use by task, time and exit code, and name the
approving device as that record shows it.

The acceptance proof for running these jobs from the phone needs more: an approval from the iPhone,
matched to the receipt in the signed approval history, with nothing done on the MacBook Pro or in the
1Password app. If the Secrets status command does not show the approving device, the crew has that
history matched (task, times, method, enrolled device and exit status). The owner only approves on
the iPhone.

### Prepare the one-time SSH setup

Do not run this setup before the launcher merges and the owner approves the
setup at the Mac. Review these steps and the exact commands for that sitting
before scheduling it.

Select an existing Pi-hole admin public key from the configured
`dev-ssh-key/public` list. Prepare an absolute path to that public key and
an absolute path for a new owner-only receipt. At the approved sitting, use
Infinitary Secrets to run the following command with the saved service token
mapped to `OP_SERVICE_ACCOUNT_TOKEN`. The separate token approval must name
the read of the new item's private-key field.

```sh
scripts/bin/prepare-pihole-phone-ssh --admin-public-key <absolute-public-key-path> --receipt <absolute-receipt-path>
```

The setup reads the Pi-hole 1 address through the existing interactive
1Password route, without passing the service token to it. It verifies that the
selected admin key is in `dev-ssh-key/public`. A `pihole-phone-ssh` item that
already exists is used only when an earlier run on the same Mac created it; see
"Run the setup again" below. The setup uses `ssh-keygen -F` to find exactly one
trusted Ed25519 host key in the existing `known_hosts` file. It stops if the
entry is missing, ambiguous or explicitly revoked. It does not accept a key from
a network scan.

The setup sends a signing request for the selected admin identity before SSH.
It pins the trusted host key and checks the existing admin login. Unless an
earlier run left the item, it then creates an SSH Key item named
`pihole-phone-ssh` in `home-ops` and saves the verified host key in its
`host-key` field. Before installation, it uses the service token in an isolated
1Password CLI session to read the item's private-key field without printing or
saving it. This read proves the item is visible to the token. A failed or empty
read stops before installing anything on Pi-hole 1; the item remains for the
next run. Only after a successful read does it install the new public key:

```text
restrict,command="/usr/bin/systemctl is-active --quiet pihole-FTL" ssh-ed25519 <public-key-data>
```

The setup reads back that exact line. It does not deploy Pi-hole, alter DNS or
add the key to another host. If any stage fails, stop and inspect the receipt
before a new attempt.
If the setup ends without a receipt, treat its outcome as unknown and do not retry.
The later locked-app proof is separate from this setup.

The receipt records `STAGE` and `CLASS`, never an address, name or secret:

| `CLASS`                 | Meaning                                                    |
| ----------------------- | ---------------------------------------------------------- |
| `none`                  | the setup finished                                         |
| `options-refused`       | OpenSSH rejected an option before connecting               |
| `no-agent`              | nothing answers on the SSH agent socket                    |
| `agent-refused`         | the agent declined to sign                                 |
| `key-refused`           | the login or signing key was not accepted                  |
| `host-key`              | the host key is missing or does not match                  |
| `timeout`               | a command or connection timed out                          |
| `unreachable`           | SSH could not connect                                      |
| `remote-command-failed` | the login worked and the command on Pi-hole 1 failed       |
| `command-failed`        | a 1Password or SSH command failed for another reason       |
| `check-failed`          | one of the setup's own checks refused an input or a result |
| `os-error`              | a program or file could not be opened                      |
| `unexpected`            | anything else                                              |

### Run the setup again

A failure at `KEY_INSTALL` or `KEY_VERIFY` adds `LEFTOVER=possible` to the
receipt: the phone key may be in root's `authorized_keys` on Pi-hole 1. The setup
never removes a line there, because rewriting the file can lose a key that
someone else is adding. Running the setup again uses the same item, does not add
the line twice and reads it back.

To remove the leftover instead, have the removal reviewed on its own before it
runs. The undo is to delete only this line, where the public key is the second and
third fields of `~/.ssh/pihole-phone-ssh.item`:

```text
restrict,command="/usr/bin/systemctl is-active --quiet pihole-FTL" ssh-ed25519 <public-key-data>
```

Delete it while nothing else is changing the file, then check that the line is
gone and the admin login still works.

A failure after `ITEM_CREATE` can leave the `pihole-phone-ssh` item. When the
setup creates the item, it records the item ID and the public key that creation
returned in `~/.ssh/pihole-phone-ssh.item`. The next run uses that item and does not
create another. It stops at `INPUTS`, `ITEM_CHECK` or `PUBLIC_KEY_READ`, without
changing anything, when the item and the record do not match. That includes an
item with no complete record, and a recorded item that was renamed or removed.

When it stops this way, do not delete or rename anything. Inspect the item and
the record first, and have it confirmed which run made the item. Removing the
item or the record needs its own approval.

To roll back, remove only the dedicated authorized key and its 1Password item.
If token exposure is suspected, revoke the service account. Ending an
Infinitary task allowance does not revoke a copied token.

The protected launcher journey uses a disposable Linux container, downloads Yarn dependencies, and checks the real Yarn and Nx path with marker credentials: `scripts/tests/home-ops-launcher-journey.sh`. Run it when this path or its coverage changes.
