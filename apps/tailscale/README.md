# Tailscale exit node

The `tailscale` LXC on Proxmox (`tailscale/ip`) is the tailnet's exit node and subnet router. The phone uses it as its exit
node, so its traffic and its DNS go phone -> tunnel -> this LXC. Provisioning is `yarn nx run tailscale:provision` (Terraform for
the LXC, then Ansible for Tailscale and its sysctls). Provision only creates a new container: its hostname carries a fresh
uuid on every run and the Terraform state (key `tailscale/terraform.tfstate` of the shared bucket) does not hold the existing container, so running it against the live exit node fails
with `CT 20170 already exists on node pve-next`. It cannot modify the existing container. Use it for a new exit node, and change
the existing one in place (below). Save an unused auth key in `tailscale/auth-key` first: [windows-dev](../../resources/windows-dev/README.md#tailscale)
joins with the same field, and a one-off key works once.

Before the first run, the computer that runs it needs two things for pve-next. The CI cluster uses both, so a computer set up
for it already has them:

- It trusts the cluster's CA for pve-next, because Terraform checks the configured API address's certificate before it sends the password
  ([The Proxmox certificate](../../resources/k8s/README.md#the-proxmox-certificate)).
- It knows the SSH host key of pve-next and holds a key that logs in as root there
  ([Trust the machines](../../resources/k8s-ci/README.md#trust-the-machines)). The Proxmox step's SSH login to pve-next stops at a host key that `~/.ssh/known_hosts` does not hold. When your SSH agent holds a key of `proxmox-ssh-key/public` (1Password), the run asks for its approval before it
  plans anything.

Terraform signs in with the `pve-next/host` and `pve-next/password` fields.

The join hands the key to `tailscale up` on its standard input. The task enables pipelining, a transport setting, and uses `no_log`, which keeps its task output out of Ansible's log. Never deploy with `ANSIBLE_KEEP_REMOTE_FILES` on. Ansible gets it in the environment variable `TAILSCALE_AUTH_KEY`. If the join fails,
provision stops with Tailscale's reason.

Provision signs in to the Proxmox host in `proxmox/ip`, so it stops before it makes anything until that host's
[SSH host key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes) is saved: `scripts/bin/save-host-key proxmox`. It reads the new container's own host key
through that same host and saves it, so the deploy at its end, `deploy-observability` and `update` sign in to that
container and nothing else.

The new container accepts every public key in `proxmox/ssh-key/public` and `dev/ssh-key/public` (one key per line, checked before Terraform runs, see [`@ha/ssh-public-keys`](../../packages/ssh-public-keys/README.md)). The keys are set when the container is created; a key added later reaches the live exit node only by adding it to `/root/.ssh/authorized_keys` in place.

A freshly provisioned exit node resolves DNS through both Pi-holes: the `nameserver` variable in `src/provision/provision.tf`
holds `pihole/ip` and `pihole2/ip` space-separated. tailscaled's peerapi forwards the phone's DNS queries with that
resolver (the LXC's OS resolver, `/etc/resolv.conf`).

The `nx` commands on this page read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the
`home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

### Updating Tailscale on the existing exit node

`yarn nx run tailscale:update` updates only the installed Tailscale package from the signed Noble stable repository. It does not
provision the container, run a system upgrade or join the tailnet again. It leaves a current or newer package in place and
enables Tailscale's automatic updates on this device. Automatic updates can restart Tailscale without a planned window,
briefly interrupting remote internet, DNS and subnet access.

For a future approved rollout, run the target from Andrew's MacBook Pro over the LAN, with console recovery available. Use a
separate window from the firstmate VM's update. Before and after, record the CLI and daemon versions and service health. After
the update, check the exit-node dashboard and alerts in Grafana, then use a remote client through the exit node to verify DNS,
internet egress and an advertised subnet route. Do not run provisioning against the existing container. The target reads
`tailscale/ip` but does not read an auth key or alter forwarding, DNS or advertised routes.

### Changing the resolvers of the existing exit node

Required for the critical alert to match the phone's path: until the live LXC's `/etc/resolv.conf` lists both Pi-holes, a
pihole-1 outage only raises the `ExitNodePiholeUnreachable` warning.

Run on the Proxmox node `pve-next` (the existing container is CT 20170, 10.2.0.170):

```sh
pct set 20170 --nameserver '10.2.0.130 10.2.0.131'   # space-separated list, one setting
pct reboot 20170                                     # restart so the container picks it up
pct exec 20170 -- cat /etc/resolv.conf               # expect a nameserver line for each Pi-hole
pct exec 20170 -- dig +short @10.2.0.130 example.com # each Pi-hole answers from inside the container
pct exec 20170 -- dig +short @10.2.0.131 example.com
```

`pct set` writes the setting to the container's config. Proxmox writes the container's `/etc/resolv.conf` when the container
starts, so do not rely on a running container picking the change up without the reboot (Proxmox's documentation does not
promise a live update for this setting). The `dig` checks need `dnsutils` in the container; if `dig` is missing, use
`pct exec 20170 -- getent hosts example.com` for the first check only.

## Observability

Everything lands in Grafana through the cluster's VictoriaMetrics. The `Tailscale exit node` dashboard
(`deployments/base/grafana/dashboards/tailscale-exit-node.json`, uid `tailscale-exit-node`) shows whether DNS answers through
the exit node, the path each peer takes (direct or DERP), DNS forward errors, DERP route removals, traffic and dropped packets
by path, the container's own CPU and tailscaled's log.

```text
LXC: tailscale status --json, journal, `tailscale metrics write`
     -- tailscale-textfile-metrics.timer (30 s) --> /var/lib/prometheus/node-exporter/*.prom
LXC: node_exporter :9100 (textfile + host) <------ vmagent job exitnode-host ---+
LXC: blackbox exporter :9115 -- dig-like probe --> pihole-1, pihole-2
                            <---------------------- vmagent job exitnode-dns ----+--> VictoriaMetrics --> Grafana, vmalert
LXC: tailscaled journal and OS logs -- rsyslog (apps/pve) --> VictoriaLogs --> Grafana (dashboard log panel)
```

| Signal                                                                                                                                                                                                                                                                                                                                      | Source                                                                                      | Configured in                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `tailscaled_*`: bytes and packets by `path` (direct_ipv4, direct_ipv6, derp, peer relay), dropped packets by `reason`, home DERP region, health messages                                                                                                                                                                                    | `tailscale metrics write`, run by the timer                                                 | `src/observability/files/tailscale-textfile-metrics.py`                                                                                   |
| `tailscale_peer_*`: per peer online, current path (`direct`, `derp`, `idle`, `offline`) with its DERP region, bytes, last handshake                                                                                                                                                                                                         | `tailscale status --json`                                                                   | the same script                                                                                                                           |
| `tailscale_dns_forward_errors_5m`, `tailscale_derp_route_removals_5m`: lines tailscaled logged in the last five minutes. tailscaled rate-limits the route removal line to one per 5 seconds after a burst of 5, so that gauge tops out near 65 and reads 51 to 63 for a healthy active phone. It is dashboard context only and has no alert | tailscaled's journal (`handleDNS fwd error`, `removing route`)                              | the same script                                                                                                                           |
| Memory, disk, network                                                                                                                                                                                                                                                                                                                       | `prometheus-node-exporter` with the textfile collector                                      | `src/observability/index.yml`                                                                                                             |
| Own CPU in cores and time waiting for CPU (the dashboard's CPU used, CPU used over time and Waiting for CPU)                                                                                                                                                                                                                                | Proxmox's `system_cpu`, `system_cpus` and `system_pressurecpusome` for the LXC (vmid 20170) | `deployments/base/grafana/dashboards/tailscale-exit-node.json`                                                                            |
| DNS answered (`probe_success`) and answer time, per `resolver` (`pihole-1`, `pihole-2`)                                                                                                                                                                                                                                                     | `prometheus-blackbox-exporter` on the LXC asking for `example.com`                          | `src/observability/index.yml`, `src/observability/templates/blackbox.yml.j2`                                                              |
| Scrape and probe jobs                                                                                                                                                                                                                                                                                                                       | vmagent                                                                                     | `deployments/production/metrics/exitnode-scrape.yaml`                                                                                     |
| Alerts                                                                                                                                                                                                                                                                                                                                      | vmalert                                                                                     | `deployments/production/alerting/exitnode-vmrules.yaml`, [alerting README](../../deployments/base/alerting/README.md#tailscale-exit-node) |

node_exporter's load, CPU and pressure series are not used for CPU: inside the LXC they show the Proxmox host, not the container.

Per-peer path is not a tailscaled client metric (those are totals by path), which is why the script derives it from
`tailscale status --json`. The two journal counts are gauges over a fixed five minute window because tailscaled reports those
events only in its log. Peers are named by their tailnet device name.

The probes run on the LXC. They see the LXC's network and the Pi-holes as the exit node reaches them, which is the last hop of
the phone's DNS. They do not cross the phone's tunnel.

**How the phone's DNS flows.** A phone using the exit node sends each DNS query over the tunnel to tailscaled's peerapi on the
LXC (tailscaled logs these as `peerapi: handleDNS fwd error: waiting for response or error from [10.2.0.130:53]`), and tailscaled
forwards it to the resolvers in the LXC's `/etc/resolv.conf`, the Pi-holes. It does not go through `100.100.100.100` on the LXC.
That address is not probed: the exit node runs with `--accept-dns=false`, so a query sent to it from the LXC itself gets a reply
with no records (the old probe failed with a 2 ms answer and zero answer records, never a timeout). Over seven days every
`handleDNS fwd error` in the exit node's journal named `10.2.0.130` and none named `10.2.0.131`, so the live LXC's resolv.conf
probably lists pihole-1 only. If so the phone has no failover to pihole-2; see
[Changing the resolvers of the existing exit node](#changing-the-resolvers-of-the-existing-exit-node).

The critical `ExitNodeDnsUnavailable` alert fires only when both Pi-holes fail, so it matches the phone's real path only once
the live LXC's `/etc/resolv.conf` lists both Pi-holes; see the section above for the commands.

### One-time setup

1. **Seal the exit node's address** (the captain, signed in to 1Password). The vmagent jobs read the `tailscale` secret
   (`ip`, from 1Password `tailscale/ip`), which is in the sealed list of `packages/configuration-1password`.
   If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
   `unset OP_SERVICE_ACCOUNT_TOKEN` first.

   ```bash
   OP_VAULT=home-ops yarn nx g @ha/secrets:seal production
   ```

   This reseals every secret in the list. It writes `infrastructure/production/secrets/tailscale-sealed.yaml` and adds it to
   that directory's `kustomization.yaml`. Commit the new file and the kustomization change.

2. **Deploy to the LXC.** `yarn nx run tailscale:deploy-observability` installs `prometheus-node-exporter` (with its textfile
   directory), `prometheus-blackbox-exporter` and the metrics writer timer. It does not change tailscaled's configuration and
   is safe to run again. It stops before changing anything if the installed Tailscale client has no `tailscale metrics`
   (needs 1.78 or later).
   `yarn nx run tailscale:provision` runs it as its last step for a new LXC.
3. **Restart vmagent** (delete its pod in the `default` namespace and let the Deployment recreate it) after the secret exists.
   vmagent reads `EXITNODE_IP` from its environment at startup, and the secret reference is optional, so a pod started
   before the secret existed has no address and skips the exit node targets.

### Check it

On the LXC:

```bash
tailscale metrics print | head                      # tailscaled client metrics
cat /etc/resolv.conf                                 # expect a nameserver line for each Pi-hole
dig +short @10.2.0.130 example.com                  # the resolvers the phone's queries are forwarded to
curl -s localhost:9100/metrics | grep -E '^tailscale_(peer_path|dns_forward|derp_route|textfile)'
curl -s 'localhost:9115/probe?module=dns_udp&target=10.2.0.130:53' | grep probe_success
systemctl list-timers tailscale-textfile-metrics.timer
```

In Grafana, the `Tailscale exit node` dashboard's `Now` row should show the phone's DNS (at least one Pi-hole answering), both Pi-holes, the exit node and
tailscaled green, and the `Peer path` panel should list the tailnet's peers.

### Tests

`yarn nx test tailscale` runs the unit tests of the metrics script (`tests/test_textfile_metrics.py`, `python3 -m unittest`), the
tests that keep the auth key unseen (`tests/test_join.py` runs the join with a stand-in `tailscale`, needs `ansible-playbook`;
`scripts/__tests__/deploy.test.ts`), the package update guard (`tests/test_update_versions.py`, needs `ansible-playbook` and
`dpkg`), and the alert rule tests (`scripts/test-rules.sh`, needs Docker). The guard test skips when its tools are unavailable.
`yarn nx lint tailscale` syntax-checks the deployment, observability and update playbooks.

### Limits

- These metrics do not change the exit node's resolvers. To change them on the existing container, see
  [Changing the resolvers of the existing exit node](#changing-the-resolvers-of-the-existing-exit-node).
- A probe from a real tailnet client using the exit node, which crosses the phone's tunnel, is a follow-up.
