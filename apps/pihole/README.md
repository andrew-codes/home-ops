# Pi-hole

Two Pi-hole v6 instances serve the household's DNS: Pi-hole 1 (`pihole/ip`) is an LXC on Proxmox (`pve-next`) and
Pi-hole 2 (`pihole2/ip`) is a container on the TrueNAS NAS, so losing `pve-next` does not take all DNS down. Provisioning Pi-hole 2 is
`nx run pihole:provision-pihole2` (`pihole:provision` is [not safe to run yet](#pi-hole-1-terraform-piholeprovision)), configuration `nx run pihole:deploy`, DNS records `nx run pihole:dns-records`.

The Tailscale exit node LXC (`apps/tailscale`, 10.2.0.170, CT 20170 on node `pve-next`) resolves through both Pi-holes, so the phone
keeps DNS when one Pi-hole is down: tailscaled forwards exit node clients' DNS through the LXC's OS resolver. A freshly
provisioned exit node gets both resolvers from the `nameserver` variable, which `nx run tailscale:provision` builds from
`pihole/ip` and `pihole2/ip`. Provision only creates a new container, so it cannot change the existing one. Change the
existing exit node in place, with the commands in [apps/tailscale/README.md](../tailscale/README.md#changing-the-resolvers-of-the-existing-exit-node).

## Pi-hole 2 on TrueNAS

`nx run pihole:provision-pihole2` runs the container play in
[`apps/truenas/src/containers`](../truenas/src/containers/index.yml) to create Pi-hole 2 on the NAS, then runs
`nx run pihole:deploy`. It reads only `truenas/ip`, `truenas/username`, `pihole2/ip`, `pihole2/nic`, `unifi/ip` and the SSH public
keys, no Proxmox setting, and never runs Terraform. Use it for the Pi-hole 2 migration.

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

| Setting                                                                                                           | Where                                                   | Meaning                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `truenas/ip`, `truenas/username`                                                                                  | 1Password, the same as `apps/truenas`                   | The NAS and the user the play connects as. The user needs `sudo`, because writing the guest files needs root on the host.                                                                                                                                                                                                           |
| `pihole2/nic`                                                                                                     | 1Password, **required**, no default                     | The NAS bridge or interface the container attaches to. It must be on the same layer 2 network (and VLAN) as `pihole2/ip`. The play fails and lists what the NAS offers when it is empty or unknown.                                                                                                                                 |
| `pihole2/ip`                                                                                                      | 1Password                                               | The container's address. Same value as the old container.                                                                                                                                                                                                                                                                           |
| `unifi/ip`                                                                                                        | 1Password                                               | The gateway, as for Pi-hole 1.                                                                                                                                                                                                                                                                                                      |
| `container_pool`, `container_image_name`, `container_image_version`, `container_memory_mib`, `container_disk_gib` | [`index.yml`](../truenas/src/containers/index.yml) vars | `fast`, `debian:trixie:amd64:default`, `auto`, `4096`, `10`. The registry names an image `release:arch:variant` and versions it by build timestamp (for example `20261210_05:24`); `auto` takes the newest, or set a timestamp to pin one. The play fails and lists the Debian images the registry has when the image is not there. |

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

1. **Set `pihole2/nic`** in 1Password (see above), and check the NAS runs 27.0 (`nx run truenas:upgrade-check`).
2. **Stop the old Pi-hole 2 on Proxmox and stop it autostarting**, so the address is free: `pct stop <vmid>` on `pve-next` (the vmid is `pihole2/ip` without its first octet, dots removed), or Stop in the web interface. Do not destroy it. Then run `pct set <vmid> --onboot 0` on `pve-next`. Without this, the old container autostarts when `pve-next` reboots (or if anyone starts it), and it would share `pihole2/ip` with the NAS container: a duplicate address that takes out half of DNS. Pi-hole 1 now answers all DNS alone. The alerts are per Pi-hole, so `PiholeDnsNotAnswering` and `PiholeHostDown` for `pihole-2` fire (critical) once it has been down for 2 and 3 minutes; silence them in Alertmanager first, or expect them until step 4 finishes.
3. **Dry run (optional, read-only):** `ansible-playbook --check -i "<truenas/ip>," -e ansible_user=<user> -e container_name=pihole2 -e container_ip=<pihole2/ip> -e container_gateway=<unifi/ip> -e '{"container_ssh_keys":["<a public key>"]}' -e container_nic_attach=<nic> apps/truenas/src/containers/index.yml`.
4. **Provision and deploy:** `OP_VAULT=<vault> nx run pihole:provision-pihole2`. It creates the container, waits for SSH, and runs the full deploy on both Pi-holes. Do not use `pihole:provision` for this, see below. To deploy again without provisioning: `nx run pihole:deploy`.
5. **Verify DNS from a client** (replace `<pihole2/ip>`):
   ```bash
   dig @<pihole2/ip> example.com +short       # answers
   dig @<pihole2/ip> doubleclick.net +short   # blocked: 0.0.0.0 or empty
   dig @<pihole1/ip> example.com +short       # Pi-hole 1 still answers
   ```
   Then check the `pihole-exporter`, `pihole-host` and `pihole-dns` targets are `up` for `pihole-2` in the vmagent targets page, the `Pi-hole` dashboard shows both, and `app_name:=pihole-FTL` lines for `hostname:pihole-2` arrive in VictoriaLogs. Run `nx run pve:deploy-guest-observability` once, so the OS logs of Pi-hole 2 carry the `pihole-2` name (it reaches the guest by address, not through Proxmox).
6. **Failover test.** Stop the Pi-hole 1 container on `pve-next` and confirm a client resolves through Pi-hole 2 (`dig @<pihole2/ip> example.com`, and a phone or laptop with both resolvers still browses). The per-Pi-hole alerts for the stopped one will fire (as in step 2); `ExitNodeDnsUnavailable` fires only if both are down. Start Pi-hole 1 again. Then the reverse: stop the Pi-hole 2 container in the NAS web interface (Containers) and confirm Pi-hole 1 alone answers, then start it.

### Pi-hole 1 Terraform (`pihole:provision`)

`nx run pihole:provision` still creates Pi-hole 1 with Terraform (`src/provision`), then runs the same Pi-hole 2 step as `provision-pihole2`, then deploys. **It is not safe to run yet**, for two reasons:

1. It reads `proxmox/host/pve`, `proxmox/username` and `proxmox/password`, which are the old Proxmox host's values, but Pi-hole 1 now lives on `pve-next`. Run against them, the apply fails with `api error: code: 401 message: authentication failure` (provider `telmate/proxmox`, `provision.tf` line 12).
2. Pi-hole 1 on `pve-next` was restored from a PBS backup, not created by Terraform. An apply would try to create a container whose vmid already exists, and Terraform state knows nothing about it.

The script has no guard: it does not check which host `proxmox/host/pve` names or whether the vmid already exists. Use `provision-pihole2` to provision only Pi-hole 2. Before running `pihole:provision`, reconcile it with the restored container: either import the container into Terraform state, or point the Terraform at `pve-next` settings and stop it from creating Pi-hole 1. That reconciliation has not been done.

### Rollback

The old Pi-hole 2 container is still on `pve-next`, stopped and with autostart off (`--onboot 0`, step 2 of the runbook). Terraform no longer manages it: `provision.tf` has a `removed` block with `destroy = false`, which drops it from Terraform's state without touching it, so an apply never stops or deletes it. To go back: stop the TrueNAS container (web interface, Containers, Stop, or `midclt call container.stop <id>`), then, only once the NAS container is stopped, `pct set <vmid> --onboot 1` and `pct start <vmid>` on `pve-next`. The address is the same, so nothing else changes. Delete the old container by hand in Proxmox, and the NAS container if you give up on it, only when you are sure; nothing in the repo deletes either.

### The NAS rebooting takes Pi-hole 2 down

The container starts on boot (`autostart`), but while the NAS reboots (`nx run truenas:upgrade`, a power cut) Pi-hole 2 does not answer for several minutes. Pi-hole 1 on `pve-next` answers alone meanwhile, so DNS stays up as long as `pve-next` does. Before an upgrade or planned reboot of either host, check the other Pi-hole answers (`dig @<other ip> example.com`), and never reboot both hosts at once. After the NAS is back, check `dig @<pihole2/ip> example.com` before touching `pve-next`. The NAS upgrade play does not check this for you.

### What was and was not confirmed

The API shape comes from the TrueNAS 27.0 API reference ([container.create](https://api.truenas.com/v27.0/api_methods_container.create.html), `container.device.*`, `container.pool_choices`, `container.image.query_registry`) and the [containers documentation](https://www.truenas.com/docs/scale/containers/containers/). **Nothing has run on the NAS, Proxmox or the Pi-holes** (agents may not). The play is exercised against a stand-in `midclt` in `nx test truenas` and syntax-checked.

Confirmed from the documentation: `container.create` is a job that takes `name`, `pool`, `image {name, version}`, `memory` (MiB), `autostart`; a NIC is added with `container.device.create` and `{"dtype": "NIC", "type": "VIRTIO", "nic_attach": ...}`; `container.start` takes the container id; the image comes from `container.image.query_registry`, whose entries are `{name, versions: [{version}]}`; the play passes the matched entry's `name` and the chosen `version` to `container.create` unchanged. The image name and timestamp versions were confirmed against the real NAS registry output (`debian:trixie:amd64:default`). A NIC device takes the interface name from either list of `container.device.nic_attach_choices` (`BRIDGE` or `MACVLAN`) in `nic_attach`; the `type` field is the virtual controller (`VIRTIO`), not the attach kind.

Not confirmed on the host, so check these on the first run:

- That `systemd-networkd` is in the registry image (the image's own `eth0.network` DHCP file is confirmed, so it is). The image has no `sshd` (confirmed on the real NAS: no `/usr/sbin/sshd`), and probably no `python3` or `sudo`, so the play installs them (next item). If SSH still never comes up, the play times out waiting for port 22 (300 s), and the manual fallback below applies.
- The guest packages. The play installs `container_guest_packages` (`openssh-server`, `python3`, `sudo`, `ca-certificates`, `iproute2`) into the stopped guest root from the NAS host, before the first start, only when `/usr/sbin/sshd`, `/usr/bin/python3` or `/usr/bin/sudo` is missing (a rerun on a finished guest does nothing). `python3` is for Ansible's modules and fact gathering, `sudo` for the deploy's `become`, `iproute2` for network facts and the Pi-hole installer, `ca-certificates` for the https git clone and mirrors. It runs `apt-get` in a `chroot` of the mount point (through sudo) with `/dev` and `/proc` bind mounted, `DEBIAN_FRONTEND=noninteractive`, `--no-install-recommends`, and a temporary `policy-rc.d` that blocks any service start. The guest's `etc/resolv.conf` is usually Debian's symlink to `/run/systemd/resolve/stub-resolv.conf`, which dangles in a chroot; it is moved aside as it is, a plain file with the play's `container_dns` is written, `getent hosts deb.debian.org` must work in the chroot before apt runs, and the original link or file is moved back afterwards. A shell `trap` unmounts `/proc` and `/dev`, removes `policy-rc.d` and restores `resolv.conf` even when apt fails. The play then links `ssh.service` into `multi-user.target.wants` itself and fails with a message when `sshd`, `python3` or `sudo` is still missing. It refuses (and points here) when the guest's `/root` is not owned by host uid 0, because apt would write files the container's root does not own; it never runs against a running container, and check mode only reports what it would install. Not confirmed on the real NAS: that apt-get works end to end in this chroot, that the host's mirror access and the chroot's `/proc` bind mount behave, and that Debian trixie's `sshd_config` default (`PermitRootLogin prohibit-password`, so root logs in with the seeded key and not a password) applies unchanged. Rejected alternatives: a registry image that already ships `sshd` (the registry lists only `debian:bookworm`, `forky` and `trixie`, all `:amd64:default`), and cloud-init (the 27.0 API cannot pass cloud-init data).
- The guest files. The 27.0 API cannot run a command in the container or pass cloud-init data, so `tasks/guest.yml` writes `/etc/systemd/network/00-home-ops-static.network`, `/root/.ssh/authorized_keys` and `/etc/hostname` into the stopped container's root dataset from the host, with the owner of the guest's `/root` directory as it appears on the host (read with `stat`, never assumed; with the default idmap on the real NAS it is `0:0`). TrueNAS calls the `.truenas_containers` datasets internal, so this depends on the dataset layout. It looks for `etc/os-release` at the dataset's mount point (confirmed layout) and under `rootfs/` and fails with a message when neither has it. It only writes while the container is `STOPPED` and never into a running one.
- The container's dataset is internal (for example `fast/.truenas_containers/containers/pihole2`, mounted at `/mnt/.truenas_containers/fast/containers/pihole2`), and `pool.dataset.query` returns nothing for it on 27.0.0 (confirmed on the real NAS). The play takes the dataset name from `container.query`, reads `refquota` and `mountpoint` with `zfs get -H -p`, and sets the cap with `zfs set refquota=<bytes>` (only when it differs), both through sudo. It does not call `pool.dataset.update` on the internal dataset. The guest root is directly at the mount point (confirmed on the real NAS, no `rootfs/` subdirectory, files owned by `root:root`); the play still also accepts a `rootfs/` subdirectory.
- That `ansible_virtualization_type` is `lxc` in the guest, which the OS-log forwarding in `apps/pve` uses to switch off the `imklog` module. If not, `imklog` logs a permission error on start; it does not stop anything.
- Whether `PIHOLE_INTERFACE` is `eth0` in the guest. The deploy now uses the guest's default interface.

**Manual fallback** when the host cannot seed the guest: in the NAS web interface open Containers, Pi-hole 2, Shell, and give the guest the address `pihole2/ip`, the gateway, and `/root/.ssh/authorized_keys` with the public keys of `proxmox/ssh-key/public`, `dev/ssh-key/public` and `home-assistant/ssh-key-public`; enable `ssh`; then run `nx run pihole:deploy`. When only the packages are the problem, install them by hand in the same shell: `apt-get update && apt-get install -y openssh-server python3 sudo ca-certificates iproute2` (the container needs working DNS first), then `systemctl enable --now ssh`. Run the play with `-e container_seed_guest=false` so it only creates the container and NIC.

## Observability

Everything lands in Grafana through the cluster's VictoriaMetrics and VictoriaLogs. The `Pi-hole` dashboard
(`deployments/base/grafana/dashboards/pihole.json`, uid `pihole`) shows both instances: whether each answers DNS, queries per
second, blocked share, query types, upstreams, top clients, host load and memory, and the FTL log.

```text
Pi-hole API  <-- pihole-exporter (in cluster) <-- vmagent job pihole-exporter --+
Pi-hole DNS  <-- blackbox exporter (in cluster) <-- vmagent job pihole-dns -----+--> VictoriaMetrics --> Grafana, vmalert
Pi-hole host: node_exporter :9100 <------------- vmagent job pihole-host -------+
Pi-hole host: pihole.log, FTL.log -- rsyslog imfile --> NodePort 30514 --> VictoriaLogs --> Grafana (Logs, Pi-hole)
```

Every series carries a `pihole` label (`pihole-1`, `pihole-2`), the same name the logs carry as `hostname`.

| Signal                                                                                    | Source                                                                               | Configured in                                                                                                               |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Queries, blocked share, query types, replies, upstreams, top clients, FTL blocking status | [pihole-exporter](https://github.com/eko/pihole-exporter) reading the Pi-hole v6 API | `deployments/base/pihole-monitoring/pihole-exporter.yaml`                                                                   |
| DNS answered (`probe_success`) and answer time (`probe_duration_seconds`)                 | blackbox exporter asking each Pi-hole for `example.com` from the cluster             | `deployments/base/pihole-monitoring/blackbox-exporter.yaml`                                                                 |
| Host load, memory, disk, network                                                          | `prometheus-node-exporter` on each Pi-hole host                                      | `src/observability/index.yml`                                                                                               |
| `pihole.log` (query log, app `pihole-dns`) and `FTL.log` (app `pihole-FTL`)               | rsyslog `imfile` on each Pi-hole host                                                | `src/observability/templates/pihole-logs-rsyslog.conf.j2`                                                                   |
| The hosts' OS logs                                                                        | rsyslog, see [Proxmox guests](../pve/README.md#proxmox-guests)                       | `apps/pve`                                                                                                                  |
| Scrape and probe jobs                                                                     | vmagent                                                                              | `deployments/production/metrics/pihole-scrape.yaml`                                                                         |
| Alerts                                                                                    | vmalert                                                                              | `deployments/production/alerting/pihole-vmrules.yaml`, [alerting README](../../deployments/base/alerting/README.md#pi-hole) |

The exporter keeps its last values when a Pi-hole stops answering its API, so "is it down" always comes from the DNS probe
and the host scrape, never from the exporter's own series. The exporter does not read host load or memory, which is why the
hosts run node_exporter.

`pihole.log` has one line per query, so it is the biggest log stream here (VictoriaLogs keeps 14 days, capped at 40 GiB, see
the [logs README](../../deployments/base/logs/README.md#retention-and-disk)). The log lines are forwarded through their own
rsyslog ruleset, so they do not also fill `/var/log/syslog` on the Pi-hole.

### One-time setup

1. **Seal the credentials** (the captain, signed in to 1Password). The exporter and the vmagent jobs read the `pihole`
   (`ip`, `password`) and `pihole2` (`ip`) secrets, from 1Password `pihole/ip`, `pihole/password` and `pihole2/ip`, which are
   in the sealed list of `packages/configuration-1password`:

   ```bash
   yarn nx g @ha/nx-secrets-generators:seal --env production
   ```

   This reseals every secret in the list. It writes `infrastructure/production/secrets/pihole-sealed.yaml` and
   `pihole2-sealed.yaml` and adds them to that directory's `kustomization.yaml`. Commit the two new files and the
   kustomization change. Both Pi-holes use the one web password, the same one `deploy.ts` sets.

2. **Deploy to the hosts.** `nx run pihole:deploy-observability` installs `prometheus-node-exporter` and the rsyslog
   forwarding of the two log files on both Pi-holes. It does not touch Pi-hole's configuration or need its password, and
   it is safe to run again. `nx run pihole:deploy` runs it as its last step. The Pi-hole hosts' OS logs need
   `nx run pve:deploy-guest-observability` to have run once, which sets the `pihole-1` and `pihole-2` host names the log
   files reuse.
3. **Restart vmagent** (delete its pod in the `default` namespace and let the Deployment recreate it)
   after the secrets exist. vmagent reads `PIHOLE_1_IP` and `PIHOLE_2_IP` from its environment at startup, and the secret
   references are optional, so a pod started before the secrets existed has no addresses and skips the Pi-hole targets.
4. **Check** the `pihole-exporter`, `pihole-host` and `pihole-dns` targets are `up` in the vmagent targets page, the
   `Pi-hole` dashboard fills, and `app_name:=pihole-FTL` returns lines in Explore on the `victorialogs` data source.

Port 9100 on each Pi-hole is open to the LAN (node_exporter's default). The Pi-hole API on port 80 is read with the
Pi-hole web password, which the exporter holds only in its pod environment.

### Tests

`nx test pihole` runs Jest for the DNS records and, through `scripts/test-rules.sh`, the `vmalert-tool` tests for the alert
rules in `tests/pihole-rules.test.yaml` (needs Docker). `nx lint pihole` checks every playbook's syntax.
