# pbs

Ansible-driven configuration for the [Proxmox Backup Server](https://www.proxmox.com/en/proxmox-backup-server) host, run remotely over SSH. It is the backup target for the sibling `pve` app's Proxmox VE host (`pve-next`). This app configures a host that already runs PBS and already has its datastore. It adopts what is there and does not create or move storage.

## Prerequisites - not automated

1. **The PBS install itself.** Follow the [official Proxmox Backup Server installation docs](https://pbs.proxmox.com/docs/installation.html) to get a host booted into a fresh PBS install, reachable over SSH. Nothing here can do this step; it needs the installer console.
2. **The datastore.** Create the datastore named `main` by hand, on a local disk that the host mounts itself (`/etc/fstab`). The host is a VM on TrueNAS, so the NAS provides the disk underneath and PBS sees a local file system. This app never creates a datastore. If `main` does not exist, the play stops with a message.
3. **Populate the 1Password items this app reads from**, before the first deploy - see [Configuration](#configuration).
4. **A key that signs in to the host.** `deploy` signs in with Andrew's key or firstmate's, never the password - see [Deploying](#deploying). On a fresh install, add Andrew's public key at the VM's console or with `ssh-copy-id`.
5. **The host's SSH host key.** `scripts/bin/save-host-key pbs` shows it, asks you to compare it at the VM's console and saves it as `pbs/ssh-host-key`. Every target here signs in only to the machine that holds [the saved key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes). While that field is missing or empty, they use the older copy in `pbs-firstmate-ssh/host-key` when there is one, so a host that has the copy needs no step here.

**Hostname assumption.** This app sets the hostname to `pbs`. Confirm before running that `pbs` does not collide with anything already on the network.

## What it manages

| Concern                                                                                                                                     | Where                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Timezone (`America/New_York`)                                                                                                               | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| DNS (`1.1.1.1`, `1.0.0.1`) and search domain (`smith-simms.family`)                                                                         | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Hostname (`pbs`) and `/etc/hosts`                                                                                                           | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Andrew's SSH public key                                                                                                                     | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| apt sources: no enterprise source, one no-subscription source (see [below](#package-and-repositories))                                      | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Proxmox Backup Server package: installed only when absent, never pinned or held                                                             | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Backup user, its ACL, prune and verify jobs and the GC schedule of datastore `main`, each added only when missing (see [Storage](#storage)) | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| QXL display driver kept from loading (see [below](#qxl-display-driver))                                                                     | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Firewall (`ufw`: SSH and the PBS web UI)                                                                                                    | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| NUT UPS monitoring (see [below](#nut-ups-monitoring))                                                                                       | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Logs and metrics sent to the cluster (see [below](#observability))                                                                          | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Backup and task health timer (see [below](#backup-and-task-health))                                                                         | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Garbage collection retry timer (see [below](#garbage-collection-retry))                                                                     | [`scripts/deploy.yml`](scripts/deploy.yml)               |
| Keep rules of the offsite datastore's prune job (see [below](#offsite-prune-job))                                                           | [`scripts/offsite-prune.yml`](scripts/offsite-prune.yml) |
| Third vote of the Proxmox cluster (see [below](#third-vote-of-the-proxmox-cluster))                                                         | [`scripts/qdevice.yml`](scripts/qdevice.yml)             |

Not managed: the network, any datastore itself, any mount, and everything of a datastore other than `main` except the keep rules above.

All rows but the last two are applied by one playbook, [`scripts/deploy.yml`](scripts/deploy.yml), run by [`scripts/deploy.ts`](scripts/deploy.ts) against the single host `pbs/ip` names. Each of the last two has a playbook and a target of its own.

## Deploying

If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```bash
OP_VAULT=<vault-name> yarn nx run pbs:deploy
```

Andrew runs this himself in Terminal on the MacBook Pro. No crew runs it, and it is not run from a phone: the backup server holds firstmate's backups. The [reviewed job list](../../scripts/bin/home-ops-jobs.md) has a `pbs:deploy` entry that is not marked for firstmate. `PBS_ENABLE_NUT` chooses whether the host monitors the UPS (see [NUT UPS monitoring](#nut-ups-monitoring)).

[`scripts/deploy.ts`](scripts/deploy.ts) reads `pbs/ip`, `pbs/username`, `pbs/backup-username`, `pbs/backup-password` and `k8s/ip` through the repo's [1Password-backed configuration API](../../packages/configuration-1password) and runs `ansible-playbook` with them through `runPlaybook` ([`packages/ansible`](../../packages/ansible)). The backup passwords, and Andrew's public key, go to `ansible-playbook` in its environment, never on its command line or in a file; the other values go as extra vars. The backup user's password goes to the host in a pipelined task, and the NUT monitor password in `upsmon.conf`, which the `secret_file` module ([`packages/ansible/library`](../../packages/ansible/library)) writes, also pipelined. Ansible writes no temporary copy of either on the deploying computer, which a killed deploy would leave behind.

`deploy.ts` signs in with a key: Andrew's (`andrew-mbp/public-key`, from the 1Password app's agent) or, once [`set-up-firstmate-keys`](../../scripts/bin/home-ops-jobs.md#firstmates-own-keys) has saved it, firstmate's (`pbs-firstmate-ssh/public key`), whichever the host accepts. It uses the matching key alone, so an agent with many keys does not run into "Too many authentication failures". When the agent holds Andrew's key, the deploy sends a signing request first, so the 1Password approval prompt shows at once. firstmate's line is limited to firstmate's address.

### Andrew's SSH key

The deploy installs Andrew's public key as an `authorized_key` for the account the playbook connects as. [`scripts/deploy.ts`](scripts/deploy.ts) reads it as `andrew-mbp/public-key` from `OP_VAULT` like every other value, so it never needs the `Private` vault. Save the public key line in the `public-key` field of an `andrew-mbp` item there. The deploy stops before the play unless the field is one public key line.

### Configuration

| Secret                             | 1Password location       | Needed when                              |
| ---------------------------------- | ------------------------ | ---------------------------------------- |
| `pbs/ip`                           | infra vault (`OP_VAULT`) | always                                   |
| `pbs/username`                     | infra vault (`OP_VAULT`) | always                                   |
| `pbs/password`                     | infra vault (`OP_VAULT`) | `deploy-qdevice`, `deploy-offsite-prune` |
| `pbs/backup-username`              | infra vault (`OP_VAULT`) | always                                   |
| `pbs/backup-password`              | infra vault (`OP_VAULT`) | always                                   |
| `k8s/ip`                           | infra vault (`OP_VAULT`) | always (the observability node)          |
| `pbs/ssh-host-key`                 | infra vault (`OP_VAULT`) | always (or its older copy)               |
| `pve-next/host`, `pve-node-2/host` | infra vault (`OP_VAULT`) | only for `deploy-qdevice`                |
| `andrew-mbp/public-key`            | infra vault (`OP_VAULT`) | always                                   |
| `truenas/ip`                       | infra vault (`OP_VAULT`) | only with `PBS_ENABLE_NUT=1`             |
| `nut/monitor-username`             | infra vault (`OP_VAULT`) | only with `PBS_ENABLE_NUT=1`             |
| `nut/monitor-password`             | infra vault (`OP_VAULT`) | only with `PBS_ENABLE_NUT=1`             |

A default deploy needs `andrew-mbp/public-key` saved in `OP_VAULT` (see above). When no [host key](#prerequisites---not-automated) is saved for the VM yet, run `scripts/bin/save-host-key pbs` before the first command here.

`pbs/backup-username` and `pbs/backup-password` are the credentials the PBS-side backup user is created with and the ones any client (`pve`, or a manual `proxmox-backup-client`) authenticates as against the `main` datastore. The play creates the user only when it is missing, and never changes the password of an existing one.

## Network

The network is not managed. A host is reached at the address in `pbs/ip`, so it is already on that address, and a play that rewrote the interface could cut off its own SSH connection. Set the address of the host when you install it, and keep `pbs/ip` in step with it. If the address has to change, change it on the console, then update `pbs/ip`.

## NUT UPS monitoring

NUT monitoring shuts this host down cleanly when the UPS on the TrueNAS host runs low. `PBS_ENABLE_NUT=1` turns it on.

> [!IMPORTANT]
> Check the UPS name and the monitor account below against the NUT server before you enable it.

To enable it, run `PBS_ENABLE_NUT=1 OP_VAULT=<vault-name> yarn nx run pbs:deploy`. [`scripts/deploy.ts`](scripts/deploy.ts) then reads `truenas/ip`, `nut/monitor-username` and `nut/monitor-password`, and the play:

- installs `nut-client` (client only, no local `upsd`) and sets `/etc/nut/nut.conf` to `MODE=netclient`;
- writes `/etc/nut/upsmon.conf` with a `MONITOR` line for UPS `ups` on the TrueNAS host (`secondary` mode, `shutdown -h +0` on `FSD` or low battery). It holds a password, so the `secret_file` module writes it, pipelined and with `no_log: true`;
- enables and starts `nut-monitor`, and restarts it only when the config changed.

Change `nut_ups_name` in [`scripts/deploy.yml`](scripts/deploy.yml) if the server names the UPS something other than `ups`.

The play converges to what the run asks for: a run without `PBS_ENABLE_NUT=1` removes an existing UPS monitor. Pass it on every deploy that must keep one.

## Third vote of the Proxmox cluster

This VM holds the third vote of the cluster that `pve-next` and the second node form ([Joining the cluster](../../apps/pve/README.md#joining-the-cluster)), so the cluster keeps its quorum while one of the three is away. Prepare the VM before the join, from either Mac:

```bash
OP_VAULT=<vault-name> yarn nx run pbs:deploy-qdevice --output-style=stream
```

[`scripts/qdevice.yml`](scripts/qdevice.yml) installs `corosync-qnetd`, adds firewall rules for TCP 5403 from the two nodes, and starts the service. It changes nothing else on the VM: the UPS monitor keeps running as it is, and `deploy` is not part of it. It logs in with `pbs/username` and `pbs/password`, only to the machine that has [the host key saved for it](#prerequisites---not-automated), and reads the nodes' addresses from `pve-next/host` and `pve-node-2/host` (`PVE_NODE` names another item).

The join lets the root key of `pve-next` in to this VM while it sets the vote up. The line it adds to `/root/.ssh/authorized_keys` ends in `home-ops-cluster-setup`, works from the address of `pve-next` only and stops working after at most 15 minutes. The join takes the line away itself. If a join could not, run `deploy-qdevice` again: it removes the line and reads that it is gone.

While this VM is away, the cluster runs on the votes of its two nodes. To replace the VM with a new one at the same address:

1. Run `pvecm qdevice remove` on `pve-next`. Both nodes must be running.
2. Install the new VM with its datastore `main` ([Prerequisites](#prerequisites---not-automated)). Run `scripts/bin/save-host-key pbs` and compare the key it shows at the VM's console, because `deploy` refuses the new VM while [the old key](../../scripts/bin/home-ops-jobs.md#after-a-machines-host-key-changes) is saved. On the computer that deploys, run `ssh-keygen -R <address>` with the address in `pbs/ip`, because `ssh-copy-id` refuses it for the same reason, and add Andrew's public key on the new VM (`ssh-copy-id`). Then run [`pbs:deploy`](#deploying). If the old VM ran the [UPS monitor](#nut-ups-monitoring), set `PBS_ENABLE_NUT=1` for it: without it the new VM has none.
3. Save the fingerprint of `proxmox-backup-manager cert info`, read at its console, in the `fingerprint` field of the `pbs` 1Password item.
4. Run [`pve:deploy`](../../apps/pve/README.md#deploying), which gives the new fingerprint to the storage `pbs-nas`. On `pve-next`, `pvesm status --storage pbs-nas` must then say `active`: the join stops while the nodes cannot use that storage.
5. Run `pbs:deploy-qdevice`, then [`pve:cluster-join`](../../apps/pve/README.md#joining-the-cluster), which sets the vote up on the new VM.

## Observability

Sends this host's logs and metrics to the Kubernetes node (`k8s/ip`, which
`deploy.ts` passes as `observability_host`), on the NodePorts the `logs` and
`metrics` deployments publish. Every task is tagged `observability`.

- Installs `rsyslog` (PBS logs to journald only) and templates
  `/etc/rsyslog.d/90-victorialogs.conf` from
  [`scripts/templates/victorialogs-rsyslog.conf.j2`](scripts/templates/victorialogs-rsyslog.conf.j2).
  It forwards everything to VictoriaLogs over TCP in RFC 5424 format (port `30514`) with a
  100MB disk queue. The file is installed at its real path and then `rsyslogd -N1` checks the
  whole configuration (`/etc/rsyslog.conf` plus `/etc/rsyslog.d`). A config that fails is rolled
  back (the previous file is restored, or the new one removed) and the play fails before rsyslog
  restarts. The `restart rsyslog` handler runs only when the config changed.
- Adds a `victoriametrics` InfluxDB (HTTP) metric server for the configured metrics service with
  `proxmox-backup-debug api`, and reconciles it with
  `api set` when the URL, organization, bucket or enabled flag drifted. PBS has no
  `proxmox-backup-manager` subcommand for metric servers, so this calls the API locally.

The `proxmox-backup-debug api` calls were checked against the PBS API schema and against a
stand-in binary, not against a real PBS host. Confirm them on the first run with
`proxmox-backup-debug api get /config/metrics/influxdb-http`.

### Metrics, dashboard and alerts

What PBS pushes is shown in Grafana (`Proxmox Backup Server`, [`deployments/base/grafana/dashboards/pbs.json`](../../deployments/base/grafana/dashboards/pbs.json)) and alerted on through Alertmanager (the `pbs` VMRule in [`deployments/production/alerting/pbs-vmrules.yaml`](../../deployments/production/alerting/pbs-vmrules.yaml), listed in the [alerting README](../../deployments/base/alerting/README.md#proxmox-backup-server)).

**Series names.** PBS sends InfluxDB line protocol, and VictoriaMetrics names each series `{measurement}_{field}` with the tags as labels. The measurements and fields come from the PBS source (`src/server/metric_collection` in `proxmox-backup`, and `proxmox-sys` for the CPU and memory fields), and the names were checked by feeding that exact line format to VictoriaMetrics v1.156.0:

| Series                                                                                                             | Labels                                           | Meaning                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `cpustat_cpu`, `cpustat_iowait_percent`                                                                            | `object="host"`, `host`                          | CPU use and I/O wait, 0 to 1                                                                                 |
| `cpustat_avg1`, `cpustat_avg5`, `cpustat_avg15`, `cpustat_cpu_count`                                               | same                                             | load average and CPU count                                                                                   |
| `memory_memtotal`, `memory_memused`, `memory_memavailable`, `memory_swapused`                                      | same                                             | bytes                                                                                                        |
| `nics_receive`, `nics_send`                                                                                        | `object="host"`, `host`, `instance` (interface)  | cumulative bytes                                                                                             |
| `blockstat_total`, `blockstat_used`, `blockstat_avail`                                                             | `object="host"`, `host`, and `datastore` for one | bytes of the file system. With no `datastore` label it is the root file system of the host.                  |
| `blockstat_read_bytes`, `blockstat_write_bytes`, `blockstat_read_ios`, `blockstat_write_ios`, `blockstat_io_ticks` | same                                             | cumulative block device counters, only when the file system has a local block device (an NFS mount has none) |

A Proxmox VE node pushes some of the same series names (`memory_memtotal` among them) with `object="nodes"`. Every alert rule and dashboard panel about the backup server therefore filters on `object="host"`, which only PBS sends, or on a label or series only PBS has (`datastore`, `pbs_*`). A bare `memory_memtotal` also matches the Proxmox VE nodes, so it would show the backup server as reporting while it is down.

PBS leaves a datastore out of these while it is in maintenance mode or, for a removable datastore, unmounted. PBS pushes every 10 seconds. To list what the cluster actually received, run this query in Grafana Explore, and compare the series names with the table:

```promql
count by (__name__) ({__name__=~"(cpustat|memory|nics|blockstat)_.*"})
```

## Backup and task health

PBS's metric server carries no task results, so a failed backup, verify, prune or garbage collection is invisible to it. [`scripts/files/pbs-health.py`](scripts/files/pbs-health.py) fills the gap. A systemd timer (`pbs-health.timer`, every 5 minutes, [`scripts/files/pbs-health.timer`](scripts/files/pbs-health.timer) and [`scripts/templates/pbs-health.service.j2`](scripts/templates/pbs-health.service.j2)) runs it and sends Prometheus text to the configured metrics service, as the [TrueNAS health job](../../apps/truenas/README.md#pool-and-disk-health) does. The script is installed as a file at `/usr/local/lib/pbs-health/pbs-health.py`, not inlined in a command. It needs only `python3` (which Ansible requires anyway) and `proxmox-backup-debug`, which calls the local PBS API as root and keeps working while the `proxmox-backup` service is stopped. Every task is tagged `observability` and `health`, and a change to the script or the service runs it once at the end of the deploy, so a script that does not work fails the deploy.

| Series                                                                                                | Labels                                               | Meaning                                                                                                                           |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `pbs_health_push_timestamp_seconds`                                                                   |                                                      | heartbeat, written last                                                                                                           |
| `pbs_health_collect_ok`                                                                               | `source`                                             | 0 when the timer could not read `services`, `datastores`, `groups`, `tasks`, `jobs_verify`, `jobs_prune`, `jobs_gc` or `gc_retry` |
| `pbs_service_up`                                                                                      | `unit`                                               | `proxmox-backup` and `proxmox-backup-proxy` are active                                                                            |
| `pbs_datastore_available`                                                                             | `datastore`                                          | 1 when PBS can open the datastore and read its file system (`/admin/datastore/<name>/status`)                                     |
| `pbs_backup_last_success_timestamp_seconds`, `pbs_backup_interval_seconds`                            | `datastore`, `namespace`, `backup_type`, `backup_id` | last good backup of each guest (`/admin/datastore/<name>/groups`) and its usual interval                                          |
| `pbs_backup_last_task_ok`, `pbs_backup_last_task_end_timestamp_seconds`                               | `datastore`, `backup_type`, `backup_id`              | result of the newest finished backup task of each guest in the last 14 days (`/nodes/localhost/tasks`)                            |
| `pbs_job_last_run_ok`, `pbs_job_last_run_end_timestamp_seconds`, `pbs_job_next_run_timestamp_seconds` | `type` (`verify`, `prune`, `gc`), `datastore`, `job` | last run of each scheduled job (`/admin/verify`, `/admin/prune`, `/admin/gc`)                                                     |
| `pbs_gc_removed_bytes`, `pbs_gc_pending_bytes`                                                        | `datastore`                                          | what the last garbage collection freed and what it kept for now                                                                   |
| `pbs_gc_retry_attempts`, `pbs_gc_retry_exhausted`                                                     | `datastore`                                          | retries of a failed garbage collection used so far, and 1 when they ran out (see [below](#garbage-collection-retry))              |

- **Task results.** A state of `OK` or `WARNINGS: n` is a success, anything else is a failure. The newest finished backup task of each guest wins, so a failure clears when the next backup succeeds. A failed backup task has no namespace in its id, so `pbs_backup_last_task_ok` has none either.
- **The schedule of a guest.** The backup job lives in Proxmox VE, so PBS does not know it. The script reads each guest's usual interval from its newest snapshots (the median gap of up to six), and the stale-backup alerts allow one and a half intervals (warning) and three (critical). A guest with fewer than three snapshots is assumed to be daily. A guest that was retired on purpose keeps alerting until its backup group is forgotten in the PBS UI, or its last snapshot is pruned. ct/20131 and ct/20144 are the exception, excluded in the rules (see the [alerting README](../../deployments/base/alerting/README.md#proxmox-backup-server)).
- **A datastore that does not answer.** A datastore disk or mount that stops answering blocks the API call in the kernel. Each call has a 30 second limit, a call that hangs is abandoned (it cannot be killed while it waits on the mount), and the datastore is reported with `pbs_datastore_available 0`. The unit has a 5 minute limit, so a run that still hangs stops before the next one starts, and the heartbeat alert covers it.
- **Dry run.** On the host, `python3 /usr/local/lib/pbs-health/pbs-health.py print` writes the metrics to stdout. `systemctl list-timers pbs-health.timer` and `journalctl -u pbs-health` show the timer and the last run.
- **Not covered.** Only scheduled verify, prune and garbage collection jobs are read from the job APIs, and backup tasks from the task list. A one-off prune or verify started by hand, and sync jobs, are not reported.
- **The API shapes were not run against a real PBS.** They come from the PBS source (`proxmox-backup` `src/api2`) and are exercised by the tests in `tests/test_pbs_health.py` with answers written out in the shape `proxmox-backup-debug api get --output-format json` prints. After the first deploy, confirm with `python3 /usr/local/lib/pbs-health/pbs-health.py print`: every `pbs_health_collect_ok` should be 1, and the `pbs_backup_*` and `pbs_job_*` series should list your guests and jobs. A `0` names the source whose output did not match.

The alert rules and their unit tests are described in the [alerting README](../../deployments/base/alerting/README.md#proxmox-backup-server). The rules are tested with `vmalert-tool` (Docker and `yq` needed): `yarn nx test pbs` runs both these and the script's unit tests, or run `scripts/test-rules.sh` and `python3 -m unittest discover -s tests` from this directory.

## Garbage collection retry

A garbage collection of an S3 datastore (the Backblaze B2 offsite datastore) makes a very large number of requests, and the bucket can answer `SlowDown` (HTTP 503) part way through. PBS does not retry the run, so the pruned chunks stay in the bucket, which costs money, until the next scheduled run, which is days away. [`scripts/files/pbs-gc-retry.py`](scripts/files/pbs-gc-retry.py) starts a failed one again. A systemd timer (`pbs-gc-retry.timer`, every 5 minutes, [`scripts/files/pbs-gc-retry.timer`](scripts/files/pbs-gc-retry.timer) and [`scripts/files/pbs-gc-retry.service`](scripts/files/pbs-gc-retry.service)) runs it. Like the health script it is installed as a file (`/usr/local/lib/pbs-gc-retry/pbs-gc-retry.py`) and needs only `python3` and `proxmox-backup-debug`. Its tasks are tagged `gc-retry`. Unlike the health script, the deploy does not run it once afterwards: running it starts a garbage collection, and the timer's first run comes 2 minutes after the timer starts.

Each run reads the last run of every datastore's garbage collection job (`/admin/gc`) and does one of these for each datastore:

| Decision    | When                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------- |
| `ok`        | the last run succeeded (`OK` or `WARNINGS`), or the job never ran                                                    |
| `wait`      | the last run failed, but the backoff since it ended has not passed                                                   |
| `start`     | the last run failed and the backoff has passed: it starts garbage collection through the PBS API                     |
| `running`   | a retry is due, or the last one was used and still runs, but a garbage collection task is running (on any datastore) |
| `capped`    | a retry is due, but 6 were already started in the last 24 hours                                                      |
| `exhausted` | the last run failed, all 5 retries of it were used and the last one has ended                                        |

- **Backoff.** Retry _n_ starts `10 min x 2^(n-1)` after the failed run ended: 10, 20, 40, 80 and 160 minutes, five retries in about five hours. The timer only decides when a retry is due, so a retry starts up to 5 minutes late.
- **An episode** is one failure and the retries of it. A failed run that the script did not start (the scheduled run, or one started by hand) opens a new episode with a fresh set of five retries. A good run closes it. The state is kept in `/var/lib/pbs-gc-retry/state.json`.
- **Safe to run often.** A lock file keeps two copies of the script apart, and it starts nothing while any garbage collection task is running. If PBS cannot be read it starts nothing and the unit fails. It only starts garbage collection: it never changes the datastore, the schedule or the other configuration.
- **The alert clears by itself.** PBS records a retry as the last run of the garbage collection job, the same as a scheduled run, so `pbs_job_last_run_ok{type="gc"}` (read by [`pbs-health.py`](scripts/files/pbs-health.py) from `/admin/gc`) turns to 1 when a retry succeeds and `PBSGarbageCollectionFailed` clears. `PBSGarbageCollectionFailed` still fires while a failure waits for its retries (after 5 minutes), and it keeps firing on a real failure. When the retries are used up, `pbs_gc_retry_exhausted` is 1 and `PBSGarbageCollectionRetriesExhausted` (critical) fires as well. A garbage collection run by hand from the PBS UI clears both.
- **Logs.** Every decision is one `key=value` line (`event=start datastore="offsite" attempts=2 ...`) with the journal priority of its level, so it reaches VictoriaLogs through rsyslog like the other logs: `journalctl -u pbs-gc-retry` on the host, or `pbs-gc-retry` in the log search.
- **Dry run.** `python3 /usr/local/lib/pbs-gc-retry/pbs-gc-retry.py status` prints the decision for each datastore and starts nothing. `systemctl list-timers pbs-gc-retry.timer` shows the timer.
- **Not run against a real PBS.** Like the health script, the API calls come from the PBS source and are tested with answers written out in the shape `proxmox-backup-debug` prints. After the first deploy, run `status` and check it lists the datastores. The retry is started with `proxmox-backup-debug api create /admin/datastore/<name>/gc`, the call behind the UI's Start GC button.

**Request rate limit.** PBS has one for S3 endpoints, but it does not fit this failure. `proxmox-backup-manager s3 endpoint update <id> --put-rate-limit <requests per second>` limits PUT requests only, and garbage collection lists and deletes objects, so it does not slow it down. A patch series that adds limits for every method (one for PUT, POST and DELETE and one for GET and HEAD) was an RFC on the Proxmox mailing list in June 2026, and is not in a release as far as is known. Check the release notes for the PBS version on the host before relying on it, and set it by hand: this app does not change the datastore or its S3 endpoint.

## Storage

Storage belongs to the host, not to this app. Datastore `main` lives on a local disk that `/etc/fstab` mounts, and the play never mounts, formats, chowns or moves anything. It reads the datastore list from PBS and adopts `main`. If `main` is missing, the play fails before it changes anything.

Every step below acts only when its object is missing, so a run never duplicates or overwrites what an admin set up:

| Object                     | Added when                               | Kept as it is when                               |
| -------------------------- | ---------------------------------------- | ------------------------------------------------ |
| Backup user                | the user does not exist                  | the user exists (the password is not reset)      |
| `DatastoreBackup` ACL      | the user has no ACL on `/datastore/main` | the ACL exists                                   |
| Prune job (`prune-main`)   | no prune job has store `main`            | any prune job has store `main`, whatever its id  |
| Verify job (`verify-main`) | no verify job has store `main`           | any verify job has store `main`, whatever its id |
| GC schedule (`weekly`)     | the datastore has no `gc-schedule`       | the datastore has a `gc-schedule`                |

Other datastores on the host (for example an S3-backed offsite datastore with a local cache) keep their settings, but the play's [retry timer](#garbage-collection-retry) starts a failed garbage collection on any of them. The [health collector](#backup-and-task-health) and the dashboard still cover every datastore that PBS lists.

The name of the adopted datastore is `pbs_datastore_name` in [`scripts/deploy.yml`](scripts/deploy.yml).

An older host can still carry an NFS mount at `/mnt/pbs` and a `proxmox-backup.service` drop-in (`RequiresMountsFor=/mnt/pbs`) from an earlier version of this app. The play no longer writes either and does not remove them. Remove them by hand if the host no longer uses that mount.

## Offsite prune job

The offsite datastore `backblaze-offsite` (Backblaze B2 bucket `smith-simms-family-pbs-next`), its prune job and its garbage collection are made by hand. This app owns one thing of them: the keep rules of the prune job, which keep the **last 4 backups of each machine** and nothing more.

Andrew runs it himself in Terminal on the MacBook Pro, and no crew runs it, because the offsite copy holds firstmate's backups. First see what it would change, then run it:

```bash
PBS_CHECK=1 OP_VAULT=home-ops yarn nx run pbs:deploy-offsite-prune --output-style=stream
OP_VAULT=home-ops yarn nx run pbs:deploy-offsite-prune --output-style=stream
```

[`scripts/offsite-prune.yml`](scripts/offsite-prune.yml) prints the job's setting before and after. With `PBS_CHECK=1` it prints the setting a run would leave and changes nothing. A run sets `keep-last 4` and removes every other keep rule, since PBS keeps whatever any one rule selects. PBS refuses the write if the prune job settings changed after the run read them. `PBS_CHECK` takes `1` or `0`, and any other value, an empty one too, stops the run. The job's id, schedule and comment stay. It changes nothing else on the server: not the datastore, its garbage collection or sync, and nothing of datastore `main`, which keeps its longer history. It reads the jobs from `/etc/proxmox-backup/prune.cfg` itself, line by line, in the spellings PBS accepts. An empty `ns` line, which the web UI writes, means the job starts at the Root namespace; how deep it goes is `max-depth`, checked separately. It stops without a change on a line or value PBS would not load, a job without a `store` or `schedule`, and a job id used twice, and prints each such line with its number and only its syntax: white space, control characters, and `prune:` or a key where the format puts it, quoted so that they show, with any other text as `<hidden>`, since a refused line can hold anything. It then has PBS load exactly what it read, before anything is shown, so PBS's own rules, a schedule's calendar syntax among them, are checked: the text goes on standard input into a private, temporary `/etc/proxmox-backup` that only that one `proxmox-backup-manager prune-job list` sees, so a save made meanwhile cannot change what PBS reads, and the real files are not touched. A file PBS does not load stops the run, naming the line PBS refuses in the same hidden form, and a check that cannot run stops it too, saying so. What PBS itself answers, then and on the write, is not printed, since it can quote the file; a refused write says which line PBS named, when it names one. PBS writes the whole file again on a change, so when a change is needed the command also stops, before showing what a run would leave, unless everything outside the offsite job is as PBS writes it: the other jobs' lines, and one empty line between jobs. It also stops without a change unless the datastore has exactly one prune job that is enabled and covers every namespace and depth. It logs in only to the machine that has [the host key saved for it](#prerequisites---not-automated), with `pbs/password`, so it needs `sshpass` like `deploy-qdevice`.

What to expect afterwards:

- **The count holds at each prune.** The job keeps its own schedule, so backups made since the last prune are there too until the next one. PBS also keeps a snapshot marked protected, beyond the 4.
- **Garbage collection frees the space**, not the prune. It removes the chunks that no kept backup uses. Read the job's result and the bucket's size afterwards to see what it saved.
- **A retired machine keeps its last 4** until someone removes its backup group. ct/20131 and ct/20144 are such machines.
- **Pruned backups do not come back from `main`.** A PBS sync copies only snapshots as new as the newest one the group has in the target. A group removed offsite as a whole is copied again while `main` still has it.
- **The older offsite backups cannot be recovered** once garbage collection has run, unless `main` still has them.

## Manual steps - not run by this task

- The PBS install itself and the creation of datastore `main` (see [Prerequisites](#prerequisites---not-automated)).
- Any reboot - the play never reboots the host on its own. After the first run that installs the QXL blacklist (see [QXL display driver](#qxl-display-driver)), reboot the VM once to unload `qxl`.
- Turning on NUT, once TrueNAS runs a NUT server (see [NUT UPS monitoring](#nut-ups-monitoring)).

## QXL display driver

The PBS VM runs on TrueNAS with a QXL display adapter, and the `qxl` DRM driver floods the kernel log with `[TTM] Buffer eviction failed` at level error, which reaches the centralized logs. PBS is headless, so the play writes `/etc/modprobe.d/blacklist-qxl.conf` (`blacklist qxl` and `install qxl /bin/false`, so the module is not pulled in by modalias or as a dependency) and rebuilds the initramfs with `update-initramfs -u -k all` only when that file changes. The play does not reboot: `qxl` stays loaded until the next reboot, so reboot the VM once after the first run and confirm `lsmod | grep qxl` prints nothing. The VM display settings on TrueNAS are not changed.

## Package and repositories

PBS 4 runs on Debian trixie and keeps its apt sources as deb822 `.sources` files. The play:

- removes any `.list` or `.sources` file under `/etc/apt/sources.list.d` that names `enterprise.proxmox.com`, because the enterprise source needs a subscription and makes `apt-get update` fail;
- adds `pbs-no-subscription.sources` only when no file under `/etc/apt` already names `pbs-no-subscription`, so a source that exists under another file name is not duplicated.

The `proxmox-backup-server` package is not pinned and not held. The play installs it only when `proxmox-backup-manager version` fails (a host from the PBS ISO already has it), at the version the repository offers then. It never upgrades a running install. A host that an earlier run held gets the hold released. To update PBS, run `apt full-upgrade` on the host yourself.

## Idempotency

Every task either checks existing state before changing it (hostname, apt sources, apt package presence via `proxmox-backup-manager version`, the package hold, PBS users, ACLs, prune jobs, verify jobs and the GC schedule) or is naturally idempotent (`apt`, `copy`, `ufw`, `ansible.posix.authorized_key`). Re-running against an already-configured host is expected to report no changes.

## What was verified, and what was not

The official PBS installation docs URL was fetched and confirmed live.

**This playbook has never been run against the real host.** Verification here is `ansible-playbook --syntax-check`, the unit tests for the health script and the alert rules, `eslint` and `prettier` against the changed files, and a read-only look at the host: it runs PBS 4 on Debian trixie, has a local `main` datastore with jobs and an ACL already in place, no NFS mount, no enterprise source and no NUT. The storage tasks were also run against a stand-in `proxmox-backup-manager` that returns that state. They made no change, and they made the five expected changes against an empty one. A real run follows PR review: by hand, watched at a terminal.

## Nx targets

| Target                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy`               | Runs [`scripts/deploy.ts`](scripts/deploy.ts), which reads its values from 1Password and runs [`scripts/deploy.yml`](scripts/deploy.yml) against the host.                                                                                                                                                                                                                                                            |
| `deploy-offsite-prune` | Runs [`scripts/deploy-offsite-prune.ts`](scripts/deploy-offsite-prune.ts), which sets the [offsite prune job](#offsite-prune-job) to keep the last 4 backups of each machine.                                                                                                                                                                                                                                         |
| `deploy-qdevice`       | Runs [`scripts/deploy-qdevice.ts`](scripts/deploy-qdevice.ts), which prepares the VM to hold the [third vote of the Proxmox cluster](#third-vote-of-the-proxmox-cluster) and changes nothing else on it.                                                                                                                                                                                                              |
| `test`                 | Runs the Python unit tests (`python3 -m unittest`: the health script, the offsite prune job, and the backup user and `upsmon.conf` tasks, checking that Ansible stages no file holding their passwords, and the removal of a leftover setup key), the `vmalert-tool` tests of the alert rules ([`scripts/test-rules.sh`](scripts/test-rules.sh), needs Docker and `yq`) and the tests of the target scripts (`jest`). |
