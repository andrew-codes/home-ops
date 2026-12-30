# Logs

VictoriaLogs (`VLSingle`, `vlsingle.yaml`) is the one place the logs of the cluster, the Proxmox hosts, the
backup server, the NAS and the Linux guests go. Grafana reads it through the `victorialogs` data source
(`deployments/base/grafana/helm-release.yaml`), and the alert push links to it.

```text
Kubernetes pods   -> vlagent (DaemonSet) ----------------------+
Proxmox VE        -> rsyslog -+                                |
Proxmox Backup    -> rsyslog -+                                v
Proxmox guests    -> rsyslog -+-> NodePort 30514 -> VictoriaLogs (VLSingle) <- Grafana: Logs dashboard
TrueNAS           -> syslog  -+                                                  and the alert push Logs button
```

## What ships logs, and where it is configured

The `nx` commands in the table read 1Password. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot
see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

| Source                        | How                                                                                                | Configured in                                                                                 | Deploy                                       |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Kubernetes pods               | `vlagent` DaemonSet reads the node's container log files and adds the pod metadata                 | `vlagent.yaml` (this directory)                                                               | Flux, the `logs` Kustomization               |
| Proxmox VE hosts              | rsyslog forwards everything over TCP as RFC 5424                                                   | [`apps/pve`](../../../apps/pve/README.md#10-observability-tasksobservabilityyml-taskslogsyml) | `yarn nx run pve:deploy-observability`       |
| Proxmox Backup Server         | the same rsyslog forwarding                                                                        | [`resources/pbs`](../../../resources/pbs/README.md)                                           | `yarn nx run pbs:deploy`                     |
| TrueNAS                       | the NAS's own remote syslog server setting, set through `midclt`                                   | [`apps/truenas`](../../../apps/truenas/README.md)                                             | `yarn nx run truenas:deploy`                 |
| LXC containers and Linux VMs  | the same rsyslog forwarding as the Proxmox host                                                    | [`apps/pve`](../../../apps/pve/README.md#proxmox-guests)                                      | `yarn nx run pve:deploy-guest-observability` |
| Pi-hole query log and FTL log | rsyslog `imfile` reads `/var/log/pihole/pihole.log` and `FTL.log` (app `pihole-dns`, `pihole-FTL`) | [`apps/pihole`](../../../apps/pihole/README.md#observability)                                 | `yarn nx run pihole:deploy-observability`    |
| Windows (the gaming PC)       | not shipped, see [Not shipped](#not-shipped)                                                       |                                                                                               |                                              |

The host, appliance and guest streams reach VictoriaLogs through its syslog listeners (`vlsingle.yaml`),
which the `victoria-logs-syslog-node-port` Service publishes (`services.yaml`). Syslog
timestamps carry no time zone, so VictoriaLogs stamps each message with the time it receives it
(`syslog.useLocalTimestamp.*`).

## What a log line carries

| Source          | Fields                                                                                                                                                                                                     |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Syslog          | `hostname`, `app_name` (the program or service), `proc_id`, `level` (`emerg`, `alert`, `critical`, `error`, `warning`, `notice`, `info`, `debug`), `severity`, `facility_keyword`, `format`, `_msg`        |
| Kubernetes pods | `kubernetes.pod_namespace`, `kubernetes.pod_name`, `kubernetes.container_name`, `kubernetes.pod_node_name`, `kubernetes.pod_ip`, `kubernetes.pod_labels.*`, `output_stream` (`stdout` or `stderr`), `_msg` |

Pod logs have a `level` only when the application logs JSON that carries one. A pod's `output_stream` is
`stderr` for many informational lines too, so it is not a severity.

## Logs dashboard

The `Logs` dashboard in Grafana (`dashboards/logs.json`, uid `logs`) is the search and filter surface:

- **Filters.** Host, Source (the syslog program), Namespace, Pod, Container, Level and a Search box for a word
  in the message. All of them start on `All`. The pickers are built so the Grafana mobile app Gaugely can list
  their options (it cannot load the VictoriaLogs plugin's query variables, HO-332 follow-up). Namespace, Pod and
  Container are Prometheus `label_values` variables on `kube_pod_info` and `kube_pod_container_info`, so they
  discover from metrics. Host, Source and Level have no metric that lines up with the log field (the metric
  `hostname` and `instance` labels name other things than the syslog hostnames, and no metric carries the syslog
  program or level), so they are fixed `custom` lists taken from the values seen in VictoriaLogs. A host,
  program or level that is not in the list can still be found with Search or Explore, and the list needs a new
  entry when a new host appears. Every filter is an anchored regular expression in a raw string,
  ``field:~`^${var:regex}$` ``, and the variables use `.*` as their All value. Grafana escapes the selected
  values through `:regex` (so `(sd-pam)` is matched as that exact program name) and leaves the All value
  alone. `.*` matches any value, including no value, so with everything on `All` both syslog lines and pod
  lines show, picking a namespace narrows to pods and picking a host narrows to syslog. Choosing a level
  leaves out the lines that have none. Keep the backquotes: a double-quoted LogsQL string rejects the
  backslashes that `:regex` adds. Do not change the All value back to `*`: plain `field:*` only matches lines
  where the field is non-empty, and no line has both a `hostname` and a `kubernetes.*` field, so a client that
  puts the All value into the query as it is returns nothing. The Grafana mobile app Gaugely does exactly
  that (HO-332: it showed 0 log lines while the same dashboard worked in a browser). A client that does its
  own variable substitution must also support the `:regex` format. Checked on Grafana 12.3.1 and on 11.6.0
  (what the chart deployed before the 13.3.1 upgrade) against VictoriaLogs v1.54.0.
- **Panels.** Counts (lines, errors and worse, hosts, pods), volume by source and by level, the busiest
  hosts, programs and pods, and the matching lines newest first.
- **Search.** Use Explore on the `victorialogs` data source for anything the filters do not cover. Some
  LogsQL to start from: `hostname:=pbs level:in(error, critical)`, `kubernetes.pod_namespace:=default
output_stream:=stderr`, `app_name:=sshd "Failed password"`.

## Alerts point at the logs

The alert push has a `Logs` button that opens the Logs dashboard on the time frame of the alerts, from 15
minutes before the first one started until now (or until 5 minutes after the last one resolved). When every
alert in the push has the same `namespace`, `pod` or `unit` label, the dashboard is filtered to it (the `unit`
label is a systemd unit and maps to Source). The template is the Home Assistant automation in
[`deployments/base/alerting/README.md`](../alerting/README.md#2-home-assistant). No rule needed a new
annotation. The Grafana, VictoriaMetrics and Alertmanager side stays as it was.

## Retention and disk

Retention is 14 days and the data size is capped at 40 GiB (`vlsingle.yaml`). When the data exceeds the cap
VictoriaLogs drops the oldest per-day partitions and keeps ingesting, so storage cannot grow unbounded.
VictoriaLogs only goes read-only if the disk itself runs out of space. The 10 GiB of headroom between the cap
and the 50Gi volume guards against that, because usage is checked periodically and VictoriaLogs recommends at
least 20% free (see
[retention by disk space usage](https://docs.victoriametrics.com/victorialogs/#retention-by-disk-space-usage)).
Both are unchanged by pod log collection: a single node cluster's pod logs are small next to what the cap allows,
and logs compress well. Check `vl_data_size_bytes` for the `victoria-logs` job in Grafana Explore after a week.
If it is near the cap, shorten the retention, or leave a noisy namespace out with
`spec.k8sCollector.excludeFilter` in `vlagent.yaml`.

## Steady repeaters that were fixed at the source

Five sources repeated the same lines every few seconds and showed up in error searches. Each was fixed where it
logs, not by dropping lines in the pipeline:

| Source                                   | Cause                                                                                                                                                                          | Fix                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| VMSingle `resetting rollup result cache` | The TrueNAS exporter sends its pool usage and disk temperature charts 15 to 20 minutes late, and any sample older than `-search.cacheTimestampOffset` flushes the rollup cache | `search.cacheTimestampOffset: 30m` in `deployments/base/metrics/vmsingle.yaml`                            |
| TrueNAS CSI driver and sidecars          | Driver at `--v=4` and sidecars hardcoded at `--v=5` log every call and lease renewal                                                                                           | `logLevel: 2` and a post-renderer patch to `--v=2` in `infrastructure/base/truenas-csi/helm-release.yaml` |
| snapshot-controller                      | `--v=5` logs every lease renewal and the standby's failed lease attempts                                                                                                       | `--v=2` in `infrastructure/base/snapshot-controller/kustomization.yaml`                                   |
| Grafana `plugins.update.checker`         | Logs `flag evaluation succeeded` at info, with `ErrorCode:` in each line                                                                                                       | `plugins.update.checker:warn` in `log.filters`                                                            |
| pihole-2 `ipmitool`                      | The node exporter collectors' ipmitool timer fails every minute in a container with no `/dev/ipmi0`                                                                            | The play stops and masks that timer                                                                       |

To check them after a change, wait a full hour after Flux and the Pi-hole play have applied it, then count each message over that hour in the `victorialogs` data source; each should be 0. Also confirm each source still works, so one that stopped reporting does not read as quiet: its containers are ready in `kube_pod_container_status_ready`, and pihole-2 logged in the last 10 minutes.
Left on purpose: etcd's `apply request took too long` (a real slow disk signal) and the Home Assistant database flood.

## vlagent memory and restarts

`vlagent` reads every container log file from the beginning on its first start on a node, then keeps its read
position in `/var/lib/vlagent-data/vlagent-kubernetes-checkpoints.json` on the node (a `hostPath` the operator
mounts). It writes that file about once a minute, so a container that dies in its first seconds never writes it
and starts over each time. That is what happened in HO-330: with the default of two sending queues per CPU core,
each buffering 8MiB blocks, and no `GOMEMLIMIT`, the first backlog read went past the old 256Mi limit and the
container was OOM killed on every start (`CrashLoopBackOff`, no endpoints, `TargetDown`).

`vlagent.yaml` now sets `remoteWriteSettings.queues: 2`, `GOMEMLIMIT=400MiB` and a 512Mi memory limit. Keep
`GOMEMLIMIT` at about 80% of the limit if you change either. Checked with vlagent v1.54.0 on a 512Mi limit and
2GB of container logs (200 files of 10MB): it reads everything, peaks near 310MiB, and after a `kill -9` it
resumes from the checkpoints instead of reading again.

vmagent scrapes VictoriaLogs and `vlagent` (jobs `victoria-logs` and `vlagent`), so the `TargetDown` rule
covers VictoriaLogs and `vlagent` themselves.

Three more alerts (the `vlagent` group in `deployments/base/alerting/vmrules.yaml`) cover what `TargetDown` (a stopped
scrape target) does not say. One warns that logs are waiting, and two critical alerts say that logs are lost. Each names
the node, not the pod, so a vlagent restart stays one alert:

- `VLAgentRemoteWriteRetries` (warning): writes of vlagent have failed for 15 minutes, so its logs wait while it retries
  them. A failed write does not say which side is at fault. Either VictoriaLogs answers with an error, for example 429
  when it is read-only because its disk is full, or vlagent cannot reach it. The log of the vlagent pod on the named
  node has the reason. `TargetDown` can fire too when VictoriaLogs is down, and the `PersistentVolume` alerts when its
  volume fills up. The rule counts failed writes and does not read the disk queue. It fires while some writes still
  succeed, and when the queue is empty because vlagent holds the block that it retries. It stops about 3 minutes after
  the last refused write, or about 4 after the last one that got no answer. A refusal of 12 minutes stays quiet while
  VictoriaLogs answers, even when the queue then needs much longer to drain.
- `VLAgentDroppingData` (critical): VictoriaLogs answered 400 or 404 and vlagent skipped the block. A version mismatch between
  vlagent and VictoriaLogs (pinned in separate files) or a wrong remote write URL causes it. The log of the
  vlagent pod on the named node (a pod of the `vlagent-vlagent` DaemonSet) has the reason. VictoriaLogs is up in
  this case.
- `VLAgentQueueDroppingData` (critical): the disk queue is full, so the oldest queued logs are dropped. It can fire while VictoriaLogs is down
  or up but refusing writes, and it can fire before `TargetDown` does.

The queue holds 2GB after compression, roughly 7.5GB of raw logs. How long that lasts depends on what the pods log in the
meantime:

| Situation                                                                                                       | vlagent queues    | The queue lasts |
| --------------------------------------------------------------------------------------------------------------- | ----------------- | --------------- |
| Normal operation                                                                                                | 99 to 120MB a day | 17 to 20 days   |
| Outage of December 15, 2026 (126 minutes)                                                                       | 16MB in total     | about 11 days   |
| Outage of December 21, 2026 (5 hours), when Home Assistant logged 12.8 million lines about its missing database | 212MB in total    | about 2 days    |

No vlagent dashboard exists, so none of the three has a dashboard link.

## Verify end to end

1. After Flux applies: `kubectl get vlagent,vlsingle -n default` shows both ready, and
   `kubectl get daemonset vlagent-vlagent -n default` has a pod on every node.
   The `vlagent-vlagent` pods are `Running` with no restarts, `kubectl get endpoints vlagent-vlagent` lists
   them, and `kubectl describe pod` shows no `OOMKilled` in Last State.
2. In Grafana open the `Logs` dashboard. `Pods logging` is above zero, and picking a namespace lists its pods'
   lines.
3. A host or guest: run `logger -t smoke "hello from $(hostname)"` on it, then search
   `app_name:=smoke` in Explore.
4. An alert: send the test alert from the [alerting README](../alerting/README.md#verify-end-to-end) and tap
   `Logs` on the push.

## Not shipped

- **Windows hosts.** The gaming PC sends metrics (`apps/gaming-pc`) but not Windows event logs. A forwarder
  (for example Fluent Bit reading the System and Application channels and sending RFC 5424 syslog to the node
  port above) fits the pinned-download pattern in `apps/gaming-pc/src/monitoring.ps1`, but it installs a
  service on the machine used for gaming and cannot be run from here. Add it once the cost can be measured
  on the machine.
- **Guests that need a manual step** are in the [Proxmox guests](../../../apps/pve/README.md#proxmox-guests) table.
