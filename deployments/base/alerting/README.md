# Metrics and alerting

VictoriaMetrics (VMSingle, in `deployments/base/metrics`) stores metrics and vmagent scrapes. vmalert plus
Alertmanager (`VMAlert`, `VMAlertmanager`, managed by the VictoriaMetrics operator) turn rules into
notifications. They live in their own Flux Kustomization, `alerting`, so a missing receiver secret never
blocks `metrics` or `grafana`.

```text
vmagent -> VMSingle <- vmalert -> Alertmanager -+-> Home Assistant webhook -> companion app push (everyone)
                                                +-> Jira work item (critical and service-down alerts only)
                                                +-> Healthchecks.io ping (Watchdog only, dead-man's switch)

vmagent -> VMSingle "storage-link" (emptyDir, 1 day) <- vmalert "storage-link" -> Alertmanager (same receivers)
          (vmagent feeds it the storage port counters; the vmalert reads them and writes its alert state there, see Storage link)

vlagent -> VictoriaLogs <- vmalert "logs" -> Alertmanager (same receivers)
          (LogsQL rules; the vmalert writes its alert state to the main VMSingle, see PS5 bridge PlayStation sign-in)

Jira (status In Progress) -> incident-ack-sync (every minute) -> Alertmanager silence for that one alert
                                                  \-> moves new incident work items from the backlog onto the board
```

- Rules are `VMRule` objects in `vmrules.yaml`. Every rule needs a `summary` (what is wrong, naming the
  target) and a `description` (the instance, job or service and the measured value). The push text is
  built from them: the title is the first alert's `summary` (plus a count of the rest) and the body is one
  `summary` line per alert. The `description` is not in the push, it is on the Grafana alert groups page
  the push opens. `dashboard_url` is optional and becomes the push's Dashboard button.
- Alertmanager config is in `vmalertmanager.yaml`. It contains no secrets: the receiver URLs, the Jira user
  and the Jira API token are read from the `alertmanager-receivers` secret (`url_file`, `username_file`,
  `password_file`).
- Alerts are grouped by severity. A new group can go out before the rest of the outage's alerts join it, for example when its first alert is already older than `group_wait` (30s) when Alertmanager receives it. Alerts that join later can then follow in one combined push about one `group_interval` (5m) later. The exceptions are `StorageLinkDown` (see [Storage link](#storage-link)) and `DocsPageFailing` (see [Home Ops docs check](#home-ops-docs-check)), which have their own pushes. A
  `critical` push is an iOS critical alert (bypasses silent mode and Do Not Disturb). A resolved push is
  sent when the alerts clear. Incident alerts also open a Jira work item, see [Incidents in Jira](#incidents-in-jira).
- Per-machine and per-service checks are vmalert rules. They do not use Healthchecks.io checks. Only the
  Watchdog heartbeat does, so the 20 free checks are not a limit on how much is monitored.
- The Watchdog covers what in-cluster alerting cannot: if the cluster, the node, vmalert, VMSingle or the
  network path is down, the pings stop and Healthchecks.io notifies you directly.

## Cluster metrics, dashboards and rules

Two exporters in `deployments/base/exporters` (their own Flux Kustomization, `exporters`, so a failing
exporter never blocks `metrics`, `grafana` or `alerting`) feed the Kubernetes dashboards and rules:

- `node-exporter` (DaemonSet, scrape job `node-exporter`): host CPU, memory, disk and network per node.
  Series carry a `node` label with the Kubernetes node name.
- `kube-state-metrics` (Deployment, scrape job `kube-state-metrics`): pod, deployment, job, node and volume
  state, including container restarts and waiting reasons, each Velero Backup as `kube_velero_backup_*` and
  the maintenance history of each Velero repository as `kube_velero_backuprepository_*` (see
  `infrastructure/base/velero/README.md`).

vmagent finds both through their Services (the jobs in `deployments/base/metrics/helm-release.yaml`).
It also adds a `cluster="home-ops"` label to everything it scrapes, because the dashboards filter on it.
vmagent's own counters carry a `pod` label, because a rolling update runs two vmagents for a few seconds and
both scrape themselves as `localhost:8429`. Aggregate a rule on those counters with `without (pod)`, so a
rollout does not change the labels of its alert.
While the main VictoriaMetrics is down or refuses writes, vmagent keeps the metrics in a queue on the node's disk, up to 50GB
(the first `remoteWrite` in the same file; the second, to the storage link store, has its own 600 MiB queue). In the outage of December 21, 2026 that queue grew by about 13GB a day, so there is room
for more than 3 days before vmagent drops the oldest metrics. That holds only while the pod stays. The queue is in the
pod's `emptyDir`: a container restart keeps it, and a new pod starts with an empty one. A rollout, a changed flag or an
eviction therefore deletes the metrics that still wait. vmagent's own counters wait in the queue too, so its rules cannot fire
in the meantime. If VictoriaMetrics is up but refuses writes, the `KubeletTargetsMissing`, `CAdvisorTargetsMissing`,
`NodeExporterTargetsMissing` and `KubeStateMetricsTargetsMissing` alerts fire after about 15 minutes instead. If it is down,
no rule of the main vmalert runs and Healthchecks.io reports the missing Watchdog ping; the independent `StorageLinkDown`
rule (section Storage link) keeps evaluating against its own store.
The kubelet and cAdvisor jobs (`kubernetes-nodes`, `kubernetes-nodes-cadvisor`) also set a `node` label
from the Kubernetes node name, which the Nodes dashboard filters on for container and PVC volume series
(`kubelet_volume_stats_*`). The kubelet reports those for PVC-backed volumes, NFS included, so the
Kubernetes Storage panels only fill for volumes mounted by a running pod.

Grafana provisions dotdc's Kubernetes / Views set (Global, Namespaces, Nodes, Pods) and Node Exporter
Full from grafana.com, pinned by revision in `deployments/base/grafana/helm-release.yaml`. They pick the
datasource through a `datasource` variable, which resolves to the default `victoriametrics` datasource.

The rules built on them:

| Rule                                                           | Severity | Fires when                                                                                 |
| -------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `NodeFilesystemFillingUp`                                      | warning  | a node disk has under 40% free and is predicted to run out within 24 hours (6 hour trend)  |
| `NodeFilesystemSpaceLow`                                       | warning  | a node disk has under 10% free for 15 minutes                                              |
| `NodeFilesystemAlmostFull`                                     | critical | a node disk has under 3% free for 5 minutes                                                |
| `KubePodCrashLooping`                                          | warning  | a container is in `CrashLoopBackOff` for 10 minutes                                        |
| `KubePodRestartingTooOften`                                    | warning  | a container restarted more than 5 times in an hour                                         |
| `NodeExporterTargetsMissing`, `KubeStateMetricsTargetsMissing` | warning  | an exporter has no scrape target for 10 minutes, so the rules above cannot fire            |
| `NodeDiskWriteLatencyHigh`                                     | warning  | writes to an NVMe disk of a node take over 100 ms on average (5 minute rate) for 2 minutes |
| `NodeIOStallPressureHigh`                                      | warning  | tasks on a node are stalled on disk I/O more than 20% of the time (5 minute rate)          |
| `EtcdSlowFsync`                                                | warning  | etcd's write ahead log fsync p99 is over 0.5 s for 2 minutes                               |
| `KubeAPIServerSlow`                                            | warning  | the API server's request p99 (watches and connects excluded) is over 5 s for 5 minutes     |

The four storage stall rules (`storage-stalls` VMRule) watch the chain from the disk up to the control
plane. The node's single NVMe has stalled writes for minutes at a time, which blocks etcd on `fdatasync`,
makes the API server miss deadlines and restarts kube-controller-manager and kube-scheduler. They need
node-exporter, the API server scrape job and the `etcd` scrape job. etcd is a static pod, and
the `etcd` job in `deployments/base/metrics/helm-release.yaml`
scrapes each control plane node on its InternalIP, which only works once the etcd flag
`listen-metrics-urls` includes the node address (set in `resources/k8s/src/deployment/templates/kubeadm-config.yaml.j2`
for a fresh cluster; an existing cluster needs the manual edit in the PR that added it). Until then the
`etcd` target is down and `TargetDown` fires for it. The node is a VM (it was an LXC container, whose
node-exporter saw the host's `nvme0n1`), so node-exporter now reports the VM's virtual disk `sda` and the iSCSI
disks of its volumes, and no `nvme*` device. `NodeDiskWriteLatencyHigh` selects `nvme[0-9]+n[0-9]+`, so it matches
nothing for the node. The physical drive's health (wear, media errors) is reported by the Proxmox host itself, see
[pve](../../../apps/pve/README.md#nvme-health-tasksnvme-healthyml).

The disk rules skip `tmpfs`, `overlay`, `squashfs`, read-only and network file systems. Network volumes
(PVCs) are covered by the `PersistentVolume*` rules from the kubelet volume stats. A scrape target that
is present but down is already caught by `TargetDown`, except the gaming PC's, which is off for much of
the day (see [Gaming PC](#gaming-pc)).

## Storage link

The cluster's disks sit on the NAS, over a separate storage network (VLAN 20). When that link stops, the main VMSingle stops answering too, because its disk is on the NAS. Every rule that reads it goes silent with it: on 2026-12-21 the storage port of the node lost its connection to the host at 2:46 AM, nothing alerted until 9:10 AM, and the apps crashed an hour in. So one rule reads a second store that does not depend on the link.

- **Second VMSingle** (`storage-link`, `deployments/base/metrics/vmsingle-storage-link.yaml`): one day of retention on an `emptyDir` of the node's own disk, never on `truenas-iscsi`. vmagent writes to it through a second `remoteWrite` in `deployments/base/metrics/helm-release.yaml` whose `urlRelabelConfig` keeps only the receive and transmit packet and byte counters of the storage port (`node_network_{receive,transmit}_{packets,bytes}_total`, device `enp6s19`, node `k8s-main`, job `node-exporter`). vmagent writes nothing else to it; the only other writer is the second vmalert, which stores the `ALERTS` and `ALERTS_FOR_STATE` series of its own rule there. Its feed queue on the node's disk is limited to 600 MiB (vmagent raises any value under 536,871,040 bytes, a little over 512 MiB, up to that, so 600 MiB is a supported value above that floor; the feed itself needs far less than 2 MiB a day). Each `remoteWrite` has its own queue, so a stuck main VMSingle does not hold it back. The store starts empty after a pod restart and refills within a minute.
- **Second VMAlert** (`storage-link`, `vmalert-storage-link.yaml`): reads, writes alert state to and evaluates against only that store, and notifies the same Alertmanager, so the push and the Jira work item follow the routes above. It selects only VMRules with the label `home-ops/rule-engine: storage-link`. The main `vmalert` has a `ruleSelector` that skips those, so the rule is not evaluated twice and never reads the main store. `StorageLinkDown` and its history are the exception to "every rule is in Grafana": the Alert rules page and the Alert history dashboard read the main store and main vmalert, so they do not list it and never record it, and its state is kept only in the second store for one day and lost with that pod. Read its state from the second vmalert's `/api/v1/alerts`. A firing alert is in Alertmanager (Alert groups, silences, the push and Jira) like any other, and its See source link opens Explore on the main store, which also holds the same port counters, so it draws only while the main store answers.
- **Rule** (`storage-link-vmrule.yaml`): `StorageLinkDown`, critical, `increase(node_network_receive_packets_total{job="node-exporter",node="k8s-main",device="enp6s19"}[1m]) == 0` for 2 minutes, evaluated every 15 seconds. The port never went a full minute without receiving in the 88 hours before the drop (the quietest minute had 29 packets), so a stopped counter means a lost link. The 1 minute window and the 2 minute wait together keep a drop that is repaired within a minute quiet. Alertmanager gives this alert its own push route (its own group, no group wait) so another critical alert that already notified cannot hold the push back; it arrives about 3.5 minutes after the drop, and the critical severity also opens the Jira work item. `node_network_carrier` is not used: it stayed 1 for the whole outage. There is no Healthchecks.io check for this.
- **Warning** `StorageLinkAlertingDown` (in `vmrules.yaml`, evaluated by the main vmalert): the second store or the second vmalert has not answered scrapes for 5 minutes. The scrape jobs are `victoria-metrics-storage-link` and `vmalert-storage-link`, and `TargetDown` leaves them to this rule. `VMAlertRuleErrors` and `VMAlertSendErrors` also read the second vmalert's counters.
- **What it does not cover.** If the node itself or its node-exporter is down, `StorageLinkDown` has no series and stays quiet. If node-exporter is down `TargetDown` covers that; if the node itself is down nothing in the cluster runs, and only the Healthchecks.io Watchdog reports it. The warning cannot be evaluated while the storage link is down (the main VMSingle is gone then), so a second store that died during an outage is not reported until the link is back.
- **Changing the port.** The device name `enp6s19` and the node `k8s-main` are in the rule and in the `remoteWrite` filter, and have to change in both. The 600 MiB limit is `maxDiskUsagePerURL` on the second `remoteWrite` only; the main store's queue policy is not touched. If the VM's storage NIC gets another PCI slot, the name changes with it.
- **Tests.** `apps/alerting/tests/storage-link-rules.test.yaml` replays the recorded counter of the 2026-12-21 outage and a drop repaired after 50 seconds.

**Repair by hand.** The apps wait 60 minutes for their disks, so a repair within that time keeps them running. Run this in the Proxmox host's Shell (`D` is the PCI address of the storage NIC `nic1`, `vmbr1` is the storage bridge):

```sh
D=0000:0b:00.0
readlink -f /sys/class/net/nic1/device | grep -q "$D" && echo 1 > /sys/bus/pci/devices/$D/remove
sleep 3; echo 1 > /sys/class/pci_bus/0000:0b/rescan; sleep 5
[ -e /sys/bus/pci/devices/$D ] || echo 1 > /sys/bus/pci/rescan; sleep 8
ip link set nic1 master vmbr1; ip link set nic1 up; sleep 10
echo "speed: $(cat /sys/class/net/nic1/speed)"
```

The alert resolves by itself once the node receives packets again.

## TrueNAS

The NAS pushes its metrics through the Graphite reporting exporter that `apps/truenas` configures. They arrive as dotted names with no labels (`truenas.nas.<family>.<...>`), and the rules read the disk or interface name out of `__name__` with `label_replace`. The `TrueNAS` dashboard in Grafana shows the same series.

The rules are the `truenas` VMRule in `deployments/production/alerting/truenas-vmrules.yaml`. Disks in the text are shown by serial number.

| Rule                                   | Severity | Fires when                                                                                                                                    |
| -------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `TrueNASMetricsMissing`                | critical | the uptime series is gone for 10 minutes: host down or unreachable, exporter off, or Graphite not ingested                                    |
| `TrueNASDiskTemperatureHigh`           | warning  | a hard disk or SATA SSD is at 50 °C or more for 15 minutes (not NVMe; reads the newest sample of the last 30 minutes, see the lag note below) |
| `TrueNASDiskTemperatureCritical`       | critical | a hard disk or SATA SSD is at 60 °C or more for 5 minutes (not NVMe)                                                                          |
| `TrueNASDiskMissing`                   | warning  | a disk that reported in the last day has no sample for 45 minutes (for 10 minutes) while other disks still do                                 |
| `TrueNASDiskTemperatureMetricsMissing` | warning  | no disk temperature series for 45 minutes (for 5 minutes) while the host still reports                                                        |
| `TrueNASDiskStatsMetricsMissing`       | warning  | no disk busy, IOPS or throughput series for 15 minutes while the host still reports                                                           |
| `TrueNASNetworkLinkDown`               | warning  | a physical interface (name starting `enp`, `eno`, `ens` or `eth`) has no carrier for 5 minutes after being up in the last 7 days              |

- **Thresholds.** The disk temperatures are typical NAS hard disk limits: drives are rated to 60 to 65 °C, and sustained 50 °C or more shortens their life. The NVMe drive in the NAS idles at about 53 °C, so these two rules skip NVMe drives (matched by serial against `truenas_smart_temperature_celsius{disk=~"nvme.+"}`) and `TrueNASNvmeTemperatureHigh` (warning, 70 °C for 15 minutes) and `TrueNASNvmeTemperatureCritical` (critical, 80 °C for 5 minutes) cover them from the SMART series. The pool numbers follow the ZFS rule of thumb that performance drops past 80% full.
- **Pool capacity is not here.** The exporter pushes pool usage (`truenas.nas.truenas_pool.usage.*`) without a pool name, so with several pools the used, total and available series each mix every pool into one, and a ratio of two of them divides numbers from different pools (it read about 0.00007 on a NAS whose pools are 0.1% to 3.5% full). It also pushes them about 15 minutes after their own timestamps, so an instant query returns nothing. The pool capacity rules read the labelled series from the health job instead (next section).
- **Disk temperature lag.** The disk temperature series reach VictoriaMetrics about 15 minutes after the time they carry: one sample every 5 minutes, stamped 19:30 and stored at 19:45. The newest disk temperature is always 15 to 20 minutes old, so the default 5 minute lookback never finds it. Measured on 2026-11-19 against the production VictoriaMetrics, every other TrueNAS family was less than 2 minutes behind. `TrueNASDiskTemperatureMetricsMissing` used `absent()` on the plain series, so it fired from the day the exporter started (2026-11-16) and never resolved, and `TrueNASDiskTemperatureHigh`, `TrueNASDiskTemperatureCritical` and `TrueNASDiskMissing` could not fire at all. They now look back 30 minutes (45 for the missing-metrics and missing-disk rules, which also covers the odd 10 minute hole). A hot disk is reported 15 to 20 minutes late, on top of the rule's `for`. Disk busy and the other families have no lag and keep their short windows, so `TrueNASDiskStatsMetricsMissing` is unchanged.
- **Gaps in the push stream.** The disks report together, so a pause of the whole push stream, for example while VictoriaMetrics restarts, silences every disk at once. The disk temperature rules read the current value with `last_over_time` over 30 minutes and the link rule over 5 minutes, so a short gap does not reset them. `TrueNASDiskMissing` looks for a disk with no sample in 45 minutes and only fires while at least one other disk has a recent sample. When every disk is quiet, `TrueNASDiskTemperatureMetricsMissing` and `TrueNASMetricsMissing` are the alerts that fire.
- **Rule tests.** `yarn nx test truenas` runs the `vmalert-tool` unit tests in `apps/truenas/tests` against these rules, and the health rule tests below. It needs Docker and `yq`, and runs in the pull request checks.
- **Unused ports and USB NICs.** `TrueNASNetworkLinkDown` ignores a port that was never up in the last 7 days, so a free port does not alert. It also ignores `enx<mac>` interfaces: those are USB NICs. The one on the NAS gets a random MAC and so a new name on every boot, has never carried a packet, and its carrier comes and goes with no cable to check. A port that is unplugged for more than 7 days stops alerting.

**Health.** The exporter has no pool health, vdev state or SMART result, and its pool usage cannot be told apart per pool, so none of the rules above can see a degraded pool, a failing disk or a full pool. The rules in the next section cover that, from a different source.

### TrueNAS health

A cron job on the NAS (`apps/truenas`, see its [README](../../../apps/truenas/README.md#pool-and-disk-health) for why and how) pushes ZFS pool, vdev, SMART and scheduled task series into VictoriaMetrics every minute: `truenas_pool_*`, `truenas_smart_*`, `truenas_task_*`, `truenas_job_*` and `truenas_health_*`, all with real labels. The rules are the `truenas-health` VMRule in `deployments/production/alerting/truenas-health-vmrules.yaml`, again in the production overlay only. Each push names the pool, the vdev and the disk by serial number and kernel name, for example `TrueNAS disk <serial> (sdb) in pool tank is FAULTED`. A disk that was pulled keeps the serial TrueNAS remembers for it.

| Rule                                                           | Severity          | Fires when                                                                                                                                                                                                                                      |
| -------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TrueNASPoolNotOnline`                                         | critical          | a pool (boot pool included) is in any state but `ONLINE` for 2 minutes                                                                                                                                                                          |
| `TrueNASPoolUsageHigh`                                         | warning           | a pool is over 80% full for 30 minutes, named by pool                                                                                                                                                                                           |
| `TrueNASPoolAlmostFull`                                        | critical          | a pool is over 90% full for 15 minutes, named by pool                                                                                                                                                                                           |
| `TrueNASPoolFillingUp`                                         | warning           | a pool is over 70% full and the 24 hour trend of its free space reaches zero within 7 days (for 1 hour)                                                                                                                                         |
| `TrueNASVdevNotOnline`                                         | critical          | a mirror or RAIDZ vdev, or a disk in one, is `DEGRADED`, `FAULTED`, `OFFLINE`, `REMOVED` or `UNAVAIL` for 2 minutes (spares that are `AVAIL` or `INUSE` are fine)                                                                               |
| `TrueNASVdevErrors`                                            | warning           | ZFS counts read, write or checksum errors on a vdev or disk, for 5 minutes. The counters stay until `zpool clear`.                                                                                                                              |
| `TrueNASPoolScanErrors`                                        | warning           | the last finished scrub or resilver found errors                                                                                                                                                                                                |
| `TrueNASScrubOverdue`                                          | warning           | a pool has gone 45 days with no finished scrub or resilver (the schedule scrubs a pool whose last scrub is over 35 days old), for 1 hour. A scrub in progress, or a pool never scrubbed, does not alert.                                        |
| `TrueNASSmartHealthFailed`                                     | critical          | a disk reports a failed SMART overall health check for 5 minutes                                                                                                                                                                                |
| `TrueNASSmartSelfTestFailed`                                   | warning           | the newest SMART self-test of a disk did not pass, for 5 minutes                                                                                                                                                                                |
| `TrueNASSmartReallocatedSectorsIncreasing`                     | warning           | a disk's reallocated sector count grew in the last 7 days                                                                                                                                                                                       |
| `TrueNASSmartPendingSectors`                                   | warning           | a disk has had pending (unreadable) sectors for 1 hour                                                                                                                                                                                          |
| `TrueNASSmartUncorrectableErrors`                              | warning           | a disk reports offline uncorrectable sectors (SMART 198) or reported uncorrectable errors (SMART 187) for 1 hour                                                                                                                                |
| `TrueNASNvmeTemperatureHigh`, `TrueNASNvmeTemperatureCritical` | warning, critical | an NVMe disk is at 70 °C (warning, 15 minutes) or 80 °C (critical, 5 minutes) or more. It idles at about 53 °C, so the hard disk 50 and 60 °C rules skip it                                                                                     |
| `TrueNASNvmeCriticalWarning`                                   | critical          | an NVMe disk raises any critical warning flag (spare low, temperature, reliability, read-only, backup) for 5 minutes                                                                                                                            |
| `TrueNASNvmeMediaErrorsIncreasing`                             | warning           | an NVMe disk logged more media errors in the last 7 days                                                                                                                                                                                        |
| `TrueNASDriveWearHigh`, `TrueNASDriveWearCritical`             | warning, critical | an SSD or NVMe drive has used more than 80% (warning) or 95% (critical) of its rated endurance, for 15 minutes. The same thresholds as `PVENVMeWearHigh` and `PVENVMeWearCritical`                                                              |
| `TrueNASNvmeSpareLow`                                          | warning           | an NVMe drive's spare capacity is within 10 points of its own threshold, for 15 minutes                                                                                                                                                         |
| `TrueNASHealthMetricsMissing`                                  | warning           | the host still reports performance metrics but the health job has not pushed for 15 minutes, so a bad pool would go unseen. Quiet when the host is down, which `TrueNASMetricsMissing` covers.                                                  |
| `TrueNASHealthSourceFailing`                                   | warning           | the job could not read `disks`, `pool`, `boot_pool`, a task type (`tasks_cloudsync`, `tasks_replication`, `tasks_snapshot`, `tasks_rsync`) or `job_history` from the middleware for 10 minutes, for example after an upgrade changed its output |
| `TrueNASSmartReadFailing`                                      | warning           | `smartctl` could not read a disk for 10 minutes                                                                                                                                                                                                 |
| `TrueNASTaskFailed`                                            | warning           | the last run of an enabled cloud sync, replication, periodic snapshot or rsync task failed, for 5 minutes. It stays on until the task runs again and succeeds. Its description never carries the failure message; read it in the TrueNAS UI.    |
| `TrueNASTaskOverdue`                                           | warning           | an enabled task has not started 15 minutes after its schedule called for it, for 5 minutes. A running task, and a task with no recorded run, do not alert.                                                                                      |

- **Sources.** Pool and disk state come from the TrueNAS middleware, SMART from `smartctl`. TrueNAS 25.10 has no SMART API, so no exporter that reads the API can offer these.
- **Counters versus gauges.** The sector counters are gauges, so "increasing" uses `delta` over 7 days. A count that was already there when the job first ran is not alerted on, and a count that stops growing resolves after the window.
- **Gaps and resolving.** A cron run can be missed, and the Graphite exporter pushes with gaps, so no rule reads a bare selector for a current value or for presence. Current values go through `last_over_time` over 5 minutes, and the heartbeat and uptime checks through `absent_over_time` over 10 minutes, so a gap cannot fire or mute an alert. The price is that an alert resolves up to 5 minutes after the state changes: a recovered pool is a new series (the `state` label changes), and the old state series stays in the window.
- **Scheduled tasks.** The job also reads the cloud sync, replication, periodic snapshot and rsync tasks and the middleware's recent job history (`truenas_task_*` and `truenas_job_*`). Each task is identified by `type`, `task` (its name, dataset or path) and `id`. The overdue rule compares `truenas_task_last_run_timestamp_seconds` with `truenas_task_last_scheduled_timestamp_seconds`, the newest time the task's cron schedule called for it in the NAS's time zone. Scrubs and SMART self-tests are not task series: `TrueNASScrubOverdue`, `TrueNASPoolScanErrors` and `TrueNASSmartSelfTestFailed` cover them. TrueNAS keeps snapshot and replication state in memory, so those tasks have no last run after a reboot until they run again and are not checked for overdue until then. The job history only feeds the dashboard.
- **Pool capacity.** The three pool usage rules divide `truenas_pool_allocated_bytes` by `truenas_pool_size_bytes` per pool, the boot pool included, and `TrueNASPoolFillingUp` also takes the trend of `truenas_pool_free_bytes`. These are the bytes of the whole pool as `zpool list` counts them (so a RAIDZ pool's size includes parity and the percentage is a little lower than the dataset view of the TrueNAS UI), read from `pool.query` and `boot.get_state`. A pool the middleware cannot give a size for has no series and cannot alert. The series only exist after the health collector with the capacity fields is deployed (`yarn nx run truenas:deploy`, run by the captain); until then these three alerts cannot fire.
- **Unit tests.** `apps/truenas/src/health/rules/truenas-health.test.yaml` runs the rules through `vmalert-tool` (part of `yarn nx test truenas`, or `bash apps/truenas/src/health/rules/test-rules.sh`; needs Docker and `yq`). It covers a healthy NAS that fires nothing, pool capacity per pool, each failure, recovery, failed and overdue tasks, gaps between pushes, the exact push text, and the fake-pool test below.

## Hardware health

The `Hardware health` dashboard (`deployments/base/grafana/dashboards/hardware-health.json`, uid `hardware-health`) shows every drive that reports SMART data, filterable by machine: the Proxmox host's NVMe (`nvme_smart_*` from `apps/pve`), all TrueNAS disks (`truenas_smart_*` from `apps/truenas`) and the gaming PC (from `apps/gaming-pc`; the PC reports only while it is on): its NVMe drives as the same `nvme_smart_*` series with `host="gaming-pc"` when Windows exposes them, or, as on the owner's machine where the drives are one AMD RAID array, the array as a single row (`gaming_pc_array_*`, with an `Array health` column of Healthy, Warning, Unhealthy or Unknown) and a `Gaming PC volumes used` panel. Its `Status` column is the worst of: wear above 80% (WATCH) or 95% (REPLACE), spare capacity within 10 points of the drive's threshold (WATCH) or at it (REPLACE), an NVMe critical warning or a failed SMART health check (REPLACE), logged media errors, pending or reallocated sectors (WATCH). Wear and spare use the thresholds of the `PVENVMeWear*`, `PVENVMeSpareLow`, `GamingPCNvmeWear*`, `GamingPCNvmeSpareLow`, `TrueNASDriveWear*` and `TrueNASNvmeSpareLow` alerts. An error count can keep a drive amber without any alert, because the media error and reallocated sector alerts fire only when the count grows. 80% leaves time to order a replacement and 95% is the point where an SSD is days to months from failing. Temperature is amber from 50 C and red from 70 C. A drive's wear is not visible for hard disks, the gaming PC's SATA drives and the per-drive wear behind its AMD RAID array, the PBS datastore, the UPS, or the Pi-hole 1, tailscale and k8s-main guests (they run on the pve NVMe drive; Pi-hole 2 runs on the TrueNAS NAS): the dashboard's `Gaps` panel lists them.

In its `Is the data arriving` row, `pve NVMe reports` shows how long ago each Proxmox VE node last pushed its NVMe health, one value per node named by its host, so a node whose timer stops is visible while another keeps pushing. It lists the nodes the `pve:expected_node` record in `deployments/production/pve-expected-nodes` names (`pve-next` and the node named in the sealed secret `pve-expected-nodes`). A value turns amber after 15 minutes and red after 25. A listed node shows `none in 7 days` in red once it has not pushed for 7 days, or if it never has, and is taken off the panel by taking it off that record: after Flux applies the change, the node leaves at the dashboard's first refresh (every 5 minutes) once the record has not named it for 2 minutes 30 seconds. The panel reads the last 2 minutes of the record as VictoriaMetrics evaluates it, 30 seconds behind the clock (its default `-search.latencyOffset`, which `deployments/base/metrics/vmsingle.yaml` keeps). If the record stops arriving, `node list` shows `missing` in amber and the panel shows the age of every node that pushed in the last 7 days, so a node silent for longer may be absent. Which nodes `PVENVMeHealthMetricsMissing` watches is set by its two definitions, not by this panel: pve-next's in `deployments/production/alerting/pve-vmrules.yaml` and the node named in the sealed secret in `deployments/production/pve-expected-nodes/pve-expected-nodes-vmrule.yaml`. `apps/grafana/tests/test_hardware_health_dashboard.py` (part of `yarn nx test grafana`; needs Docker) runs that panel's query in VictoriaMetrics. It is one query so VictoriaMetrics reads every node's state at one time and a refresh shows each node once; it returns `none in 7 days` as -1 and `missing` as -2, which the panel's value mappings name, and never an age below 0.

## Proxmox VE host

The `Proxmox VE host` dashboard (`deployments/base/grafana/dashboards/pve.json`, uid `pve-host`) shows each Proxmox VE node (the Node variable, all by default): CPU, memory, `local-lvm` use, guests (with their node), storages, NVMe health and the age of each data source. CPU temperature, drive speed and the sensor sources are titled `(not per node)`: they come from node_exporter in two containers and follow the host those containers run on, not the picked node. It reads the Proxmox metric stream (`apps/pve`), node_exporter in the tailscale and pihole-1 containers (the host's sensors and drive, joined on `instance` with `node_uname_info{release=~".+-pve"}`) and the NVMe health series. Every alert of the `pve` VMRule (`deployments/production/alerting/pve-vmrules.yaml`) carries it as its `dashboard_url`. A push groups alerts by severity and its Dashboard button opens the first available `dashboard_url`, so a push that mixes alerts may open another dashboard. Besides the drive and trim rules ([Hardware health](#hardware-health)), the `pve-host` group has:

| Alert                                    | Severity          | Fires when                                                                                                                                                                                                          |
| ---------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PVEHostMetricsMissing`                  | warning           | no host metrics (`object="nodes"`) from pve-next, also if it never reported, for 10 minutes. Other nodes are named in the private list below, so one outage raises one alert                                        |
| `PVEExpectedNodeMetricsMissing`          | warning           | a node named in the sealed secret `pve-expected-nodes` (no name is in this repository) sent no host metrics for 10 minutes, also if it never did; quiet while the secret does not exist                             |
| `PVEMemoryHigh`                          | warning           | memory over 97% used for 30 minutes (low available memory, not proof a guest will be killed). The host sits near 95% for days, so a lower limit would push constantly                                               |
| `PVELocalLVMHigh`, `PVELocalLVMCritical` | warning, critical | `local-lvm`, which holds every guest disk, over 80% (warning) or 90% (critical) for 30 minutes. The warning stays active while the critical one is pending and an inhibit rule hides it once the critical one fires |
| `PVECPUTemperatureHigh`                  | warning           | CPU Tctl over 90 C for 15 minutes                                                                                                                                                                                   |
| `PVEDriveWriteSlow`                      | warning           | `nvme0n1` averages over 100 ms per write for 2 minutes                                                                                                                                                              |

- **`PVEHostMetricsMissing` is not `PBSMetricsMissing`.** Both hosts send `memory_memtotal`, so the rule selects `object="nodes"`, which the backup server's series do not carry. It covers pve-next alone; a node that joins is added to the private list of `PVEExpectedNodeMetricsMissing`, and removing its name retires its alert.
- **The NVMe health heartbeat is watched per node.** Each node's NVMe health timer pushes `nvme_health_push_timestamp_seconds` under its own `host` label. `PVENVMeHealthMetricsMissing` names pve-next in the `pve` VMRule, and a rule of the same name in `pve-expected-nodes` reads the same private list for any other node, so one node whose timer has not pushed for 25 minutes raises it while the other keeps pushing, also a listed node that never pushed.
- **The critical route also opens a Jira work item.** `PVELocalLVMCritical` is critical, so besides the push it opens an incident work item like every critical alert (see [Incidents in Jira](#incidents-in-jira)).
- **A down host cannot report itself.** Grafana, VictoriaMetrics and vmalert run on k8s-main, a guest of `pve-next`, so a dead host raises nothing here. The Healthchecks.io heartbeat covers that case.
- **Sensor and drive rules need only one container.** They take `max` over node_exporter in the tailscale and pihole-1 containers, so either is enough. The earlier `NodeDiskWriteLatencyHigh` watches the drive from the k8s-main guest, which no longer sees it.
- **Unit tests.** `apps/pve/tests/pve-rules.test.yaml` covers each rule firing, its edge and the series that must stay quiet, and `pve-rules-expected.test.yaml` the rules of the private list, rendered by the Flux CLI with a stand-in name (`yarn nx test pve`; needs Docker). A bounded check (`apps/pve/tests/nvme_heartbeat_cases.py`) runs `PVENVMeHealthMetricsMissing` over every push history of pve-next, a listed node and an unlisted host, with the secret present and absent.

## Proxmox Backup Server

The backup server pushes its host and datastore usage through its InfluxDB metric server (`resources/pbs`), and a systemd timer on the same host (`resources/pbs/scripts/files/pbs-health.py`, see its [README](../../../resources/pbs/README.md#backup-and-task-health)) pushes what the metric server cannot carry: backup and job results, the age of each guest's last good backup, datastore availability and a heartbeat. The `Proxmox Backup Server` dashboard in Grafana shows both. The rules are the `pbs` VMRule in `deployments/production/alerting/pbs-vmrules.yaml`. Guests are named as Proxmox does, `vm/100` or `ct/101`.

| Rule                                   | Severity | Fires when                                                                                                                                                                               |
| -------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PBSMetricsMissing`                    | critical | no host metrics for 10 minutes (for 5): the host is down or unreachable, `proxmox-backup-proxy` is stopped or hung on a datastore disk that does not answer, or the metric server is off |
| `PBSHealthMetricsMissing`              | warning  | the host still reports but the health timer has not pushed for 20 minutes (for 5). Quiet when the host is down, which `PBSMetricsMissing` covers.                                        |
| `PBSHealthSourceFailing`               | warning  | the timer could not read `services`, `datastores`, `groups`, `tasks` or a job list from the PBS API for 10 minutes, for example after an upgrade changed the output                      |
| `PBSServiceDown`                       | critical | `proxmox-backup` or `proxmox-backup-proxy` has been inactive for 5 minutes. Check `systemctl status` and `journalctl` for the unit on the PBS host.                                      |
| `PBSDatastoreUnavailable`              | critical | PBS cannot open a datastore for 5 minutes. Usually the datastore disk is not mounted or does not answer (see [Storage](../../../resources/pbs/README.md#storage)).                       |
| `PBSDatastoreMetricsMissing`           | warning  | a datastore that reported in the last day has had no usage sample for 15 minutes (for 10) while the host still reports: maintenance mode, or unmounted                                   |
| `PBSDatastoreUsageHigh`                | warning  | a datastore is between 80% and 90% full for 30 minutes                                                                                                                                   |
| `PBSDatastoreAlmostFull`               | critical | a datastore is over 90% full for 15 minutes                                                                                                                                              |
| `PBSDatastoreFillingUp`                | warning  | a datastore is over 70% full and the 7 day trend of its free space reaches zero within 14 days (for 1 hour)                                                                              |
| `PBSBackupFailed`                      | warning  | the newest backup task of a guest ended with an error, for 5 minutes. It clears when the next backup of that guest succeeds.                                                             |
| `PBSBackupStale`                       | warning  | the last good backup of a guest is more than 1.5 times its usual interval old (a daily guest: 36 hours), for 15 minutes                                                                  |
| `PBSBackupVeryStale`                   | critical | the last good backup of a guest is more than 3 times its usual interval old                                                                                                              |
| `PBSVerifyFailed`                      | critical | the last run of a verify job failed, which usually means corrupt or missing chunks                                                                                                       |
| `PBSPruneFailed`                       | warning  | the last run of a prune job failed                                                                                                                                                       |
| `PBSGarbageCollectionFailed`           | warning  | the last garbage collection of a datastore failed. The PBS host retries it by itself, and this clears when a retry succeeds.                                                             |
| `PBSGarbageCollectionRetriesExhausted` | critical | the last garbage collection of a datastore failed and the host used all its retries (see [Garbage collection retry](../../../resources/pbs/README.md#garbage-collection-retry))          |

- **The schedule is read from the backups.** The backup job lives in Proxmox VE, so PBS does not know it. The timer takes the median gap between a guest's newest snapshots as its usual interval, so a weekly guest is not treated as a late daily one. A guest with fewer than three snapshots is assumed to be daily. A guest retired on purpose keeps alerting until its backup group is forgotten in the PBS UI. The exception is ct/20131 and ct/20144, whose containers were destroyed on 15 December while their PBS backups remain: the three backup rules leave them out by VMID in `pbs-vmrules.yaml`. Drop that exclusion once their backup groups are forgotten, or if either VMID is taken by a new guest.
- **Job failures stay until the next run.** The verify and prune jobs run on a schedule, so a failed one alerts until the job is fixed and run again by hand from the PBS UI. A failed garbage collection is also retried by the host (up to five times in about five hours), so it clears by itself when a retry succeeds; `PBSGarbageCollectionRetriesExhausted` fires when they ran out.
- **Gaps and resolving.** The timer pushes every 5 minutes and a push can be missed, so no rule reads a bare selector for a current value or for presence. Current values go through `last_over_time` over 5 minutes (PBS's own series) or 15 minutes (the timer's), and presence through `absent_over_time`. The values are the latest sample, so an alert resolves on the next push after the state changes.
- **The usage rules use the datastore's file system.** The `main` datastore uses a PBS VM disk backed by TrueNAS. The offsite datastore uses S3-backed cloud storage.
- **Unit tests.** `resources/pbs/tests/pbs-rules.test.yaml` runs the rules through `vmalert-tool` (`resources/pbs/scripts/test-rules.sh`, or `yarn nx test pbs`; needs Docker and `yq`). It covers a healthy host that fires nothing, each failure (including a silent backup server while a Proxmox VE node still reports), a gap between pushes, recovery, and the exact push text. The script has its own tests in `resources/pbs/tests/test_pbs_health.py`.

## Windows CI reset

The `windows-ci` VMRule (`deployments/production/alerting/windows-ci-vmrules.yaml`) covers the service that gives the Windows CI VM its jobs: stopped, held too long, not reporting, a failed reset and an old clean snapshot. Each alert's description in that file says what it means and what to do, and [If it goes wrong](../../../resources/windows-ci/README.md#if-it-goes-wrong) in the windows-ci README covers the service.

## Gaming PC

The gaming PC (`apps/gaming-pc`, see its [README](../../../apps/gaming-pc/README.md#metrics-and-sensors)) is scraped by vmagent as the `gaming-pc` job: `windows_exporter` for the RTX 5090's temperature, fan and power and the frame rate, and OhmGraphite for the Ryzen 9 9950X3D's temperature. The `Gaming PC` dashboard in Grafana shows both. The rules are the `gaming-pc` VMRule in `deployments/production/alerting/gaming-pc-vmrules.yaml`. A scheduled task on the PC also writes the NVMe drives' SMART health (when Windows exposes them), the disk array's health and the volumes' free space as a textfile that windows_exporter serves (`apps/gaming-pc`, see its [README](../../../apps/gaming-pc/README.md#drive-health)), for the `Hardware health` dashboard and the drive rules below.

| Rule                                                            | Severity          | Fires when                                                                                                                                                |
| --------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GamingPCGpuTemperatureHigh`                                    | warning           | the GPU is at 85 °C or more for 5 minutes. NVIDIA rates the RTX 5090 for 90 °C and gaming sits at about 80 °C.                                            |
| `GamingPCGpuTemperatureCritical`                                | critical          | the GPU is at 90 °C or more, its rated maximum, for 2 minutes                                                                                             |
| `GamingPCGpuFanStopped`                                         | critical          | the GPU fan reads 0 RPM while the GPU is above 70 °C, for 3 minutes. Fan stop at idle is normal and does not alert.                                       |
| `GamingPCCpuTemperatureHigh`                                    | warning           | the hottest CPU temperature sensor is at 85 °C or more for 10 minutes. The 9950X3D is specified for 95 °C and boosts into the 80s.                        |
| `GamingPCCpuTemperatureCritical`                                | critical          | the hottest CPU temperature sensor is at 90 °C or more for 5 minutes                                                                                      |
| `GamingPCNvmeHealthSourceFailing`                               | warning           | `smartctl` could not read an NVMe drive of the PC (or could not run at all, device `scan`) for 10 minutes                                                 |
| `GamingPCNvmeCriticalWarning`                                   | critical          | an NVMe drive reports a non-zero `critical_warning` for 5 minutes                                                                                         |
| `GamingPCNvmeMediaErrors`                                       | critical          | an NVMe drive logged new media and data integrity errors in the last day (for 5 minutes)                                                                  |
| `GamingPCNvmeWearHigh`, `GamingPCNvmeWearCritical`              | warning, critical | an NVMe drive has used more than 80% (warning) or 95% (critical) of its rated endurance, for 15 minutes. The same thresholds as the `PVENVMeWear*` alerts |
| `GamingPCNvmeSpareLow`                                          | warning           | an NVMe drive's spare capacity is within 10 points of its own threshold, for 15 minutes                                                                   |
| `GamingPCArrayDegraded`                                         | warning           | Windows reports the disk array (the AMD RAID array the NVMe drives are combined into) as Warning or Unknown for 10 minutes, only while the PC is up       |
| `GamingPCArrayUnhealthy`                                        | critical          | Windows reports the disk array as Unhealthy for 5 minutes, only while the PC is up                                                                        |
| `GamingPCArrayHealthSourceFailing`                              | warning           | `Get-PhysicalDisk` or `Get-Volume` failed on the PC for 10 minutes, so the array and volume rules cannot see it                                           |
| `GamingPCVolumeFreeSpaceLow`, `GamingPCVolumeFreeSpaceCritical` | warning, critical | a fixed volume has less than 10% (warning, 30 minutes) or 5% (critical, 15 minutes) free, only while the PC is up                                         |
| `GamingPCDriveHealthStale`                                      | warning           | the drive health textfile is more than 20 minutes old while the PC is up (the `Gaming-PC-DriveHealth` task stopped writing it), for 10 minutes            |

- **The push names the game.** Each `summary` ends with `while playing <game>` when the FPS summary reports one, because the question is what was running when it got hot. The text reads the active application at the moment the alert fires (a `query` template), so the alert's labels do not change when the game does.
- **The drive rules are the pve host's, for another job.** The PC reports the same `nvme_smart_*` series with the same labels as the Proxmox host (`host="gaming-pc"`), so the dashboard needs nothing of its own. The `pve` rules exclude `job="gaming-pc"` and the rules above read only it, so a drive is never reported as the other machine's, with the other machine's text. There is no "metrics missing" rule, because the PC is off most of the day. `GamingPCDriveHealthStale` instead reads `gaming_pc_drive_health_timestamp_seconds` (not `nvme_health_push_timestamp_seconds`, which `PVENVMeHealthMetricsMissing` watches) and only judges it while windows_exporter is up, because windows_exporter keeps serving the last textfile when the task stops writing it. Only NVMe drives are read.
- **Behind AMD RAID there is no per-drive SMART.** The owner's NVMe drives are one array in the BIOS, so Windows reports the array (`Get-PhysicalDisk`: `AMD-RAID Array 1`, BusType RAID) and smartctl finds no NVMe device, which is normal and quiet. The wear, spare and media error rules above never fire for this machine; the array rules (`gaming_pc_array_health_status`: 0 Healthy, 1 Warning, 2 Unhealthy, 3 Unknown) and the volume space rules do, judged only while windows_exporter is up so they resolve when the PC shuts down. Options, not implemented: AMD RAIDXpert tools, or exposing the drives directly, which destroys the array.
- **The PC being off is not an alert.** It is off or asleep for much of the day, so there is no "PC down" rule, the rules above only see data while it is on, and `TargetDown` skips the `gaming-pc` job.
- **The thresholds are sustained on purpose.** Both CPU rules and the GPU warning wait several minutes, so a boost spike or a shader compile does not push the phone.
- **What the GPU sensor cannot see.** NVIDIA does not expose the hotspot on Blackwell, and a standard RTX 5090 has no sensor on its 12V-2x6 power connector, which can run hotter than the core. These rules protect the core and the fans.
- **Unit tests.** `apps/gaming-pc/tests/gaming-pc-rules.test.yaml` runs the rules through `vmalert-tool` (`apps/gaming-pc/scripts/test.sh`, or `yarn nx test gaming-pc`; needs Docker and `yq`). It covers a sustained warning and critical, a spike that stays quiet, the game name appearing and disappearing, fan stop while cool and while hot, the CPU thresholds, an off PC firing nothing, and each drive rule (a healthy drive staying quiet, an unreadable drive, a critical warning, new versus old media errors, wear and spare) and each array and volume rule (healthy quiet, degraded, unhealthy and unknown, resolving when the PC goes down, an unreadable array, low and critical space, a full volume on an off PC). `apps/pve/tests/pve-rules.test.yaml` has the matching test that the `pve` rules ignore the PC's drives.

## Pi-hole

The two Pi-holes (`apps/pihole`, see its [README](../../../apps/pihole/README.md#observability)) are watched by four vmagent jobs, all labelled `pihole` (`pihole-1`, `pihole-2`): `pihole-web-api` (a request to each Pi-hole's web API, `http://<ip>/api/auth`, through the blackbox exporter; 200 or 401 is an answer), `pihole-dns` (a DNS query for `example.com` sent from the cluster through the blackbox exporter), `pihole-host` (node_exporter on each host: memory, disk and `up`) and `pihole-exporter` (the Pi-hole v6 API). The `Pi-hole` dashboard in Grafana shows them next to the FTL log. The rules are the `pihole` VMRule in `deployments/production/alerting/pihole-vmrules.yaml`.

| Rule                       | Severity | Fires when                                                                                                 |
| -------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `PiholeDnsNotAnswering`    | critical | the DNS probe to a Pi-hole fails or returns no answer for 2 minutes                                        |
| `PiholeWebApiNotAnswering` | warning  | the web API probe to a Pi-hole fails for 10 minutes; the exporter's statistics may be stale                |
| `PiholeHostDown`           | critical | a Pi-hole host's metrics have not been scraped for 3 minutes                                               |
| `PiholeDnsSlow`            | warning  | a Pi-hole still answers, but takes more than 0.5 seconds for 10 minutes (cached answers take milliseconds) |
| `PiholeQueryRateHigh`      | warning  | a Pi-hole averaged more than 30 queries per second over the last 10 minute slots, for 15 minutes           |
| `PiholeHighLoad`           | warning  | a Pi-hole's own container averages more than 1 CPU core over 5 minutes, for 10 minutes                     |
| `PiholeMemoryLow`          | warning  | under 10% of the host's memory is available for 10 minutes                                                 |

- **"Is it answering" is the probe, not `up`.** A Pi-hole whose FTL has stopped still has a host that answers node_exporter, so `PiholeDnsNotAnswering` and `PiholeHostDown` are separate. The exporter keeps its last values when the API stops answering, so no rule reads its series to decide a Pi-hole is down.
- **`PiholeHighLoad` reads the container's own CPU, never `node_exporter`'s.** Inside these containers `node_exporter` reports the host's load, CPU time and pressure (`node_load*`, `node_cpu_*`, `node_pressure_*`), so a busy neighbour on the same hypervisor made the old load rule fire for a Pi-hole that used about 0.01 cores. The rule reads the hypervisor's view instead: Pi-hole 1 from Proxmox (`system_cpu` times `system_cpus` for `host="pihole1"`) and Pi-hole 2 from TrueNAS (the container's `cpu.user` plus `cpu.system` cgroup series, in percent, matched by a pattern on the series name because the container id is in it). Never use Proxmox's `host="pihole2"`: it was the old container, destroyed on 15 December. Do not wrap the TrueNAS series in a subquery: that reads about five times too low. The `pihole` label is added in the rule, because neither series has it. The same two readings feed the CPU panels on the `Pi-hole` dashboard, which also shows the time each container spends waiting for CPU. There is no load-average rule for a Pi-hole: slow answers are `PiholeDnsSlow`.
- **`TargetDown` still covers the exporter and the blackbox exporter** (jobs `pihole-exporter`, `pihole-dns` and `pihole-web-api`: a down target there means the monitoring broke, not a Pi-hole). It skips `pihole-host`, which `PiholeHostDown` covers with the Pi-hole's name and a critical severity.
- **`PiholeWebApiNotAnswering` is the only rule input that notices the API stopping while the exporter keeps its last values.** The exporter keeps its last values when a Pi-hole stops answering its API (`pihole_dns_queries_today` stood at 249511 for 20 hours and nothing fired), so no rule reads its series to decide. The probe asks the same port the exporter reads (HTTP, port 80), without a password: 401 counts as answering. It does not prove the monitoring password is right: the exporter's own log shows login refusals, and a refused login with this probe passing means the Pi-hole's web password differs from the sealed `pihole/password`.
- **Before the secrets exist the host scrape and the DNS and web probes have no targets**, so `PiholeHostDown`, `PiholeDnsNotAnswering`, `PiholeDnsSlow` and `PiholeWebApiNotAnswering` do not fire: the `pihole-host`, `pihole-dns` and `pihole-web-api` jobs drop a target whose address is unset or empty instead of scraping or probing it. The exporter's target is its fixed in-cluster address, so `TargetDown` can still fire for `pihole-exporter`. `PiholeHighLoad` reads the hypervisor's series and does not need the secrets.
- **Unit tests.** `apps/pihole/tests/pihole-rules.test.yaml` runs the rules through `vmalert-tool` (`apps/pihole/scripts/test-rules.sh`, or `yarn nx test pihole`; needs Docker).

## Home guard

The home guard (`infrastructure/base/home-guard`) keeps an nftables table on the node that stops devices on the home network from routing through it into the cluster. The `home-guard` VMRule in `deployments/production/alerting/home-guard-vmrules.yaml` reads kube-state-metrics.

| Alert               | Severity | Fires when                                                                                          |
| ------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `HomeGuardNotReady` | warning  | a pod in the `home-guard` namespace has not been ready, or its readiness is unknown, for 15 minutes |

Its unit test is `apps/alerting/tests/home-guard-rules.test.yaml`, run by `apps/alerting/scripts/test-rules.sh`.

## Tailscale exit node

The Tailscale exit node (`apps/tailscale`, the `tailscale` LXC, see its [README](../../../apps/tailscale/README.md#observability)) is the path the phone's traffic and DNS take. Two vmagent jobs watch it, both read from the LXC itself: `exitnode-host` (node_exporter, with tailscaled's client metrics, the per-peer path, DNS forward errors and DERP route removals the textfile timer writes) and `exitnode-dns` (a DNS query for `example.com` asked from the exit node by a blackbox exporter on it, labelled `resolver`: `pihole-1`, `pihole-2`, the resolvers tailscaled's peerapi forwards the phone's queries to). The `Tailscale exit node` dashboard in Grafana shows them next to tailscaled's log. The rules are the `exitnode` VMRule in `deployments/production/alerting/exitnode-vmrules.yaml`.

| Rule                           | Severity | Fires when                                                                              |
| ------------------------------ | -------- | --------------------------------------------------------------------------------------- |
| `ExitNodeDnsUnavailable`       | critical | neither Pi-hole answers the exit node's own query for 2 minutes, so phones get no DNS   |
| `ExitNodeDown`                 | critical | the exit node's host metrics have not been scraped for 3 minutes                        |
| `ExitNodeTailscaledNotRunning` | critical | tailscaled's backend state is not Running for 2 minutes                                 |
| `ExitNodePiholeUnreachable`    | warning  | the exit node's own query straight to a Pi-hole fails for 2 minutes                     |
| `ExitNodeDnsForwardErrors`     | warning  | more than 10 DNS queries per five minutes could not be forwarded for 10 minutes         |
| `ExitNodeMetricsSourceFailing` | warning  | the textfile writer could not read its status, journal or metrics source for 10 minutes |

- **This is the exit node's view, not the phone's.** The probes run on the LXC. They catch the LXC's network and the Pi-holes as the exit node reaches them, which the cluster's Pi-hole probe cannot. They do not cross the phone's tunnel; the `Peer path` panel and the forward error rule show that side.
- **The phone's DNS does not use tailscaled's 100.100.100.100 proxy.** It goes through tailscaled's peerapi, which forwards to the LXC's OS resolvers (the Pi-holes). With `--accept-dns=false` 100.100.100.100 answers no records on the LXC, so it is not probed. `ExitNodeDnsUnavailable` is the resolver path as the phone sees it, while `PiholeDnsNotAnswering` is the cluster's view. It fires only when both Pi-holes fail, so it matches the phone's real path only once the live LXC's `/etc/resolv.conf` lists both Pi-holes. Until then a pihole-1 outage raises only the `ExitNodePiholeUnreachable` warning. The fix, run on `pve-next`, is in the [exit node README](../../../apps/tailscale/README.md#changing-the-resolvers-of-the-existing-exit-node).
- **The forward error rule reads a count of tailscaled journal lines over a fixed five minutes**, written as a gauge (`tailscale_dns_forward_errors_5m`), because tailscaled reports this event only in its log. The threshold comes from a week of the exit node's logs and is expected to be tuned.
- **There is no route removal alert.** `tailscale_derp_route_removals_5m` counts a log line tailscaled rate-limits to one per 5 seconds after a burst of 5, so it cannot pass about 65 per five minutes (the burst explains readings above 60), and a healthy phone session holds it at 51 to 63. No threshold separates a flapping peer from a phone in use, so the gauge is dashboard context only; sustained failures are covered by the other rules.
- **`TargetDown` still covers the DNS probe job** (`exitnode-dns`: a down target means the blackbox exporter on the LXC broke). It skips `exitnode-host`, which `ExitNodeDown` covers with a critical severity.
- **Before the `tailscale` secret exists there are no targets**, so no alert fires: both jobs drop a target with no address.
- **Unit tests.** `apps/tailscale/tests/exitnode-rules.test.yaml` runs the rules through `vmalert-tool` (`apps/tailscale/scripts/test-rules.sh`, or `yarn nx test tailscale`; needs Docker).

## Infinitary nightly update

The firstmate VM updates [Infinitary](../../../resources/firstmate-vm/README.md#nightly-update) every night at 11 PM Eastern time. It pushes two series to VictoriaMetrics when the run ends: `infinitary_update_success` (1 when the app runs the newest stable version, else 0) and `infinitary_update_last_run_timestamp_seconds`, both with a `host` label. The rules are the `infinitary-update` VMRule in `deployments/production/alerting/infinitary-update-vmrules.yaml`.

| Rule                     | Severity | Fires when                                                                   |
| ------------------------ | -------- | ---------------------------------------------------------------------------- |
| `InfinitaryUpdateFailed` | warning  | the last run, at most 27 hours ago, did not end on the newest stable version |
| `InfinitaryUpdateMissed` | warning  | the VM reported in the last 30 days, but no run for 27 hours                 |

- **27 hours, not 24.** Two runs can end 26 hours and 5 minutes apart: the clocks go back, and the second run uses its full time limit of one hour.
- **Nothing fires before the first report**, so the rules are quiet until the update is deployed. After 30 days without a report they go quiet again.
- **Unit tests.** `resources/firstmate-vm/tests/infinitary-update-rules.test.yaml` runs the rules through `vmalert-tool` (`resources/firstmate-vm/scripts/test-rules.sh`, or `yarn nx test firstmate-vm`; needs Docker).

## windows-dev disk space

The `windows-dev-disk` VMRule in `deployments/production/alerting/windows-dev-disk-vmrules.yaml` reads the startup disk figures behind the Infinitary computers dashboard (total minus used). Its daily lows are the dashboard's `Daily minimum free space` panel.

| Rule                     | Severity | Fires when                                                   |
| ------------------------ | -------- | ------------------------------------------------------------ |
| `WindowsDevDiskSpaceLow` | warning  | C: on windows-dev has had under 100 GiB free for over 1 hour |

- **What to do.** Check what holds the space. If it reads below 80 GiB on two days in one week, ask home-ops to check a 100 GiB expansion.
- **A missing reading is not a reading.** The rule reads only a size and a used figure read together in the last 90 seconds. While windows-dev is off, the alert does not start. Its 1 hour wait starts again when an evaluation finds no low pair that fresh, so a skipped report does not always restart it.
- **A firing alert holds for 1 hour** after the last low reading, also when the space came back or the readings stopped. Its text therefore says what was last read.
- **It finds the computer by name.** Renaming windows-dev in Infinitary silences the rule until its selector is changed.
- **Unit tests.** `apps/alerting/tests/windows-dev-disk-rules.test.yaml`, run by `apps/alerting/scripts/test-rules.sh`.

## Door locks

The `DoorLockUnavailable` rule (warning) is the `door-locks` VMRule in `deployments/production/alerting/door-lock-vmrules.yaml`. It reads `homeassistant_entity_available` from Home Assistant's metrics and fires when a door lock stays unavailable for 10 minutes, for example when Z-Wave is down. The push reads `Front door lock is unavailable`.

- **Which entities count.** The rule names the locks it watches. A new or renamed lock must be added to it.
- **Unit tests.** `apps/alerting/tests/door-lock-rules.test.yaml` (`yarn nx test alerting`, needs Docker).

## Control4 license service

The `LicenseServiceUnreachable` rule (warning, opens a Jira incident) is the `license-service` VMRule in `deployments/production/alerting/license-service-vmrules.yaml`. It fires when `https://drivers.andrew.codes/v1/keys` has not answered for an hour. Licensed drivers keep working for up to 30 days without the service, so nothing else would show the outage.

- **What it reads.** `probe_success` from the vmagent job `control4-licenses-public`, which asks through the blackbox exporter the Pi-hole probes use (`deployments/base/pihole-monitoring/blackbox-exporter.yaml`, module `https_200`), so a restart of that exporter pauses both. The request leaves the cluster and comes back through Cloudflare and the tunnel.
- **Limits.** A single answer starts the hour again. If the exporter itself is down there is no `probe_success`, and `TargetDown` covers that. When the house is offline the push cannot leave; the Watchdog covers that.
- **Unit tests.** `apps/alerting/tests/license-service-rules.test.yaml` (`yarn nx test alerting`, needs Docker).

## etcd backup

The `EtcdBackupStale` and `EtcdBackupMissing` rules (both warnings) are the `etcd-backup` VMRule in `deployments/production/alerting/etcd-backup-vmrules.yaml`, in a file of their own. They read `kube_cronjob_status_last_successful_time` of the CronJob `etcd-backup` in the `velero` namespace, from kube-state-metrics. The CronJob runs every 6 hours and is described in [`infrastructure/base/etcd-backup`](../../../infrastructure/base/etcd-backup/README.md).

- **`EtcdBackupStale`.** The last success is over 13 hours old, for 15 minutes. Two runs may have failed or not started.
- **`EtcdBackupMissing`.** The metric is absent for 7 hours: the CronJob never succeeded, or it is gone.
- **Limits.** A run that uploads but fails its read-back leaves no success, so it alerts. A run that never starts because the node is down leaves the old success in place, so the first alert comes 13 hours after it.
- **Unit tests.** `apps/alerting/tests/etcd-backup-rules.test.yaml` (`yarn nx test alerting`, needs Docker).

## Nightly backups

The three nightly offsite backups each have a `Stale` and a `Missing` rule, and the license database copy has four more, all warnings, in the `nightly-backup` VMRule (`deployments/production/alerting/nightly-backup-vmrules.yaml`). A warning pushes to everyone and opens no Jira work item.

| Alert                                | Backup                                                                                                                          | Fires when                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `VeleroBackupStale`                  | Velero Schedule `velero-offsite`, 04:30 UTC ([`infrastructure/base/velero`](../../../infrastructure/base/velero/README.md))     | the last successful backup finished over 26 hours ago, for 15 minutes                |
| `VeleroBackupMissing`                | the same                                                                                                                        | `velero_backup_last_successful_timestamp` of `velero-offsite` is absent for 26 hours |
| `HomeAssistantDatabaseBackupStale`   | `pg_dump` CronJob `home-assistant-postgres-backup`, 03:30 UTC ([`home-assistant-db`](../home-assistant-db/backup-cronjob.yaml)) | the last successful run finished over 26 hours ago, for 15 minutes                   |
| `HomeAssistantDatabaseBackupMissing` | the same                                                                                                                        | `kube_cronjob_status_last_successful_time` of the CronJob is absent for 26 hours     |
| `LicenseDatabaseBackupStale`         | D1 export CronJob `license-db-backup`, 08:00 UTC ([`license-db-backup`](../../production/license-db-backup/README.md))          | the last successful run finished over 26 hours ago, for 15 minutes                   |
| `LicenseDatabaseBackupMissing`       | the same                                                                                                                        | `kube_cronjob_status_last_successful_time` of the CronJob is absent for 26 hours     |
| `LicenseDatabaseCopyUnverified`      | hourly CronJob `license-db-backup-check`, which reads the newest export on the share                                            | the last successful check finished over 3 hours ago, for 15 minutes                  |
| `LicenseDatabaseCopyCheckMissing`    | the same                                                                                                                        | `kube_cronjob_status_last_successful_time` of the check is absent for 26 hours       |
| `LicenseDatabaseOffsiteUnverified`   | hourly CronJob `license-db-backup-offsite-check`, which lists the export's Backblaze folder                                     | the last successful check finished over 3 hours ago, for 15 minutes                  |
| `LicenseDatabaseOffsiteCheckMissing` | the same                                                                                                                        | `kube_cronjob_status_last_successful_time` of the check is absent for 26 hours       |

- **What they read.** `VeleroBackupStale` reads Velero's `velero_backup_last_successful_timestamp`, the gauge the `Hours since last backup` panel of the Velero backups dashboard shows. Velero sets it from its Backup objects every minute, so a Velero restart keeps it. `HomeAssistantDatabaseBackupStale` and `LicenseDatabaseBackupStale` read their CronJob's `lastSuccessfulTime` from kube-state-metrics, `kube_cronjob_status_last_successful_time`.
- **26 hours.** It is one missed night plus 2 hours, the mark at which the dashboard panel turns red. The stale rules then wait 15 more minutes before they fire. Each run takes a few minutes at most, so a failed, partially failed or skipped night alerts about 2 hours 15 minutes after its schedule. The age alone cannot tell a failed run from one that is still running, so the description names both. A Velero backup started by hand from the schedule (`--from-schedule velero-offsite`) counts as a success of the schedule, and so does a Job created by hand from the CronJob (`kubectl create job --from=cronjob/home-assistant-postgres-backup`), so a successful manual run near the nightly slot can hide a failed or skipped night.
- **The copy itself.** An export that succeeded says nothing about a copy removed or damaged afterwards, so `license-db-backup-check` fails unless the newest folder is from the last nightly run (due two hours after its 08:00 UTC schedule) and its two encrypted files match their checksums. It sees the share, so `license-db-backup-offsite-check` lists Backblaze and fails unless the last nightly copy is there, due eight hours after the 08:00 UTC schedule.
- **Failure has no rule of its own.** Neither source says whether the newest run failed: Velero sets `velero_backup_last_status` back to 1 every minute, and kube-state-metrics does not export a Backup's phase. A failed night leaves the last success in place, so the stale rule is the failure alert.
- **A source that goes away.** Both stale rules take the newest value of the last 2 days, so the age keeps growing and the alert still fires on time while Velero is down or after the CronJob is deleted. The `Missing` rules fire after 26 hours without the series, and keep firing once the 2 day window is empty. They also cover a schedule or CronJob that has never succeeded: a new one, as after a rebuild, gets its first success within 24 hours, before the wait ends. A `Missing` alert resolves as soon as the series is back, even when its success is old. While the 2 day window still holds the old samples, a stale rule whose success is over 26 hours old is already firing and goes on firing. After more than 2 days without the series the window is empty, so the stale rule fires again only after a fresh 15 minute wait. So the summary of a `Missing` alert says that last-success reporting is unavailable, and its resolved push means the reporting is back, not the backup.
- **Limits.** A Velero backup that Velero calls `Completed` counts as a success, even when it moved no volume data (see the Velero README's troubleshooting). The upload of the dumps and exports to Backblaze is the TrueNAS cloud sync task, which `TrueNASTaskFailed` and `TrueNASTaskOverdue` cover.
- **Unit tests.** `apps/alerting/tests/nightly-backup-rules.test.yaml` (`yarn nx test alerting`, needs Docker): a success every night stays quiet, a failed night fires once the 26 hours and the 15 minute wait have passed, a Velero that stops reporting and a deleted CronJob still fire on time and then hand over to `Missing`, a Velero that comes back with an old success after 3 days resolves `Missing` before `Stale` fires, a Velero restart gives one alert, and a schedule or CronJob that never succeeded fires `Missing`. `scripts/test-alertmanager.sh` checks, with each rule's labels from the rule file, that the ten alerts are warnings and reach the push only.

## Home Ops docs check

The `docs-watch` VMRule (`deployments/production/alerting/docs-watch-vmrules.yaml`) watches the CronJob that runs the docs check on every edit of the Home Ops Confluence space, described in [`docs-watch`](../../production/docs-watch/README.md). All four are warnings.

| Alert                | Fires when                                                                        |
| -------------------- | --------------------------------------------------------------------------------- |
| `DocsPageFailing`    | the job reported a version that fails the check, in the last hour                 |
| `DocsWatchRunFailed` | a run of the last hour failed, also one a later run made up for                   |
| `DocsWatchStale`     | the last successful run finished over an hour ago                                 |
| `DocsWatchMissing`   | no successful run has been reported for an hour, so it never ran or it is deleted |

- **The finding.** The job pushes `docs_check_failing` with the labels `page` (the content's ID), `item` (the content itself, a comment or an attachment), `version` (that item's) and `kind`: 1 while the version fails, then one 0, which resolves the alert. No label or annotation holds page text.
- **Its own push.** `DocsPageFailing` has its own route, one group per alert with no `group_wait`, so it does not wait out the warning group's `group_interval`.
- **The push only.** `DocsPageFailing` carries no `incident` label, so it opens no Jira work item: nothing about the page is written anywhere else.
- **Unit tests.** `apps/alerting/tests/docs-watch-rules.test.yaml` (`yarn nx test alerting`, needs Docker).

## PS5 bridge PlayStation sign-in

The `PlayStationSignInLost` and `PlayStationSignInFailing` rules (both warnings) are the `ps5` VMRule in `deployments/production/alerting/ps5-vmrules.yaml`. They read the log of the PS5 bridge (`ps5-mqtt`, [`deployments/base/ps5`](../ps5)) in VictoriaLogs, so the logs vmalert evaluates them. A warning pushes to everyone and opens no Jira work item. Both say to renew the NPSSO token and link to the [token renewal page](https://smithsimms.atlassian.net/wiki/spaces/HA/pages/333971458) (`runbook_url`). Their `dashboard_url` is the Logs dashboard on the bridge's container.

| Alert                      | Fires when                                                                                                                                                                                                                                           | Becomes active                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `PlayStationSignInLost`    | a start of the bridge logged `Account '<account>' retrieval failed. Activity for this account will not be tracked.` and no later start has finished its sign-ins, one alert per account                                                              | within about 2 minutes of a start whose sign-in PlayStation refused |
| `PlayStationSignInFailing` | an account's polls by the newest bridge container have been refused with `Is your NPSSO code valid?` for an hour, one alert for the bridge, whose summary names the account when it is the only one whose polls failed and a refusal must be its own | an hour after the running bridge's first refused poll               |

- **Why the log.** On 2026-12-08 PlayStation refused the sign-in at a start, and nothing alerted for 13 days. The bridge logged the line within a second of the start. Home Assistant's availability of the account's entities misses it: it drops to unavailable a few minutes after the failed start, but every Home Assistant restart shows the last values as available again for about 3 minutes, so an availability rule would resolve and fire again. The age of the values misses it too: in normal operation they went 37 hours without a change.
- **The push.** An active alert joins the shared warning group, so its push usually goes out about 30 seconds later (`group_wait`). When that group already went out for another warning, it waits for the group's next push, up to 5 minutes (`group_interval`). The resolved push follows the same schedule. The push's Dashboard button opens the first alert's `dashboard_url`, so a push that groups these alerts with other warnings can open another dashboard.
- **At start.** The bridge signs in to each account once, logs the line for each refused one, and does not try again until it restarts. `PlayStationSignInLost` counts each such line as soon as it is logged and keeps it until a later start finishes its sign-ins. The bridge starts its web server, and logs `Server listening on PORT`, only after every account has a result, so that line marks a finished start. A restart that crashes before it, as the starts with `getaddrinfo EAI_AGAIN mqtt` did in production, or that stalls on a later account, clears nothing. Only a start that finishes with the account signed in resolves the alert, within about 2 minutes. The deployment's `Recreate` strategy keeps two starts from overlapping, so the order of the lines tells which start came later.
- **While running.** When its access token expires, every hour in production, the bridge renews its sign-in with a refresh token. When PlayStation refuses that, for example after a password change or when Sony ends the session, the bridge tries the NPSSO token at every account poll (every minute, every 5 seconds while a console is awake), and when that is refused too every poll logs `There was a problem retrieving your PSN access code. Is your NPSSO code valid?`. Every poll ends by publishing the account's availability over MQTT, and a good poll publishes its state just before it. The bridge logs each message it receives (`MQTT Message received ps5-mqtt/account/<id>`), so each account's own messages tell its polls apart: a poll with a state message was good, and one without failed. The refusal line names no account, and the bridge publishes apart from its polls, so another account's messages can come between a refusal and its poll's availability. A good poll is never refused, so `PlayStationSignInFailing` reads the lines of the newest container over the last 5 minutes in log order and gives each refusal to the next failed poll. A refusal at start, which the bridge follows with `Activity for this account will not be tracked`, counts for none. A poll counts once its availability is logged, so a new refusal changes nothing until a failed poll finishes after it. An account fails on a refusal when its newest finished poll was given one. An error of PlayStation's presence service does not count. When the messages of two failing accounts overlap, a refusal can go to the other account's poll, and then neither account's next good poll shows that the refused one recovered. So after the newest refusal given to a poll, the rule also keeps the row while an account can still be the refused one: its first poll to finish after that refusal ended within 2.5 seconds of it, and since the refusal it has had no good poll and finished fewer than two polls. The bridge logs a refusal as the refused poll ends and publishes that poll's availability at once, and the local broker returns it within milliseconds. Each round of polls starts 5 seconds or a minute after the one before, so a poll of the next round that ends later cannot be the refused one. An account's second poll after a refusal surely started after it. The rule returns one row for the bridge while an account fails on a refusal or can still be the refused one, valued at the failed polls of every account whose newest finished poll failed. The refused account's first good poll ends the row at the next evaluation. When another account's poll that ended within 2.5 seconds of the last refusal failed, as when its polls fail with other errors right after the refused account's, that account's next poll ends the row, up to one poll later. Either way the hour of `for: 1h` starts over. So the alert becomes active an hour after the first refused poll, which comes at the next hourly renewal, within about 2 hours of the loss. A failure that clears before the hour never fires, unless that other account's next poll comes after the hour. An account refused at start is never polled, which `PlayStationSignInLost` covers. The bridge keeps running without the account until it restarts with a renewed token.
- **Which account.** The refusal line does not name its account. So `PlayStationSignInFailing` has no account label: a label that changes makes vmalert start a new alert and its hour over ([vmalert and VictoriaLogs, FAQ](https://docs.victoriametrics.com/victorialogs/vmalert/)). A query in the summary names the account by its PlayStation id while it is the only account whose polls failed in the last 5 minutes and one of the refusals in them must be its own: `PS5 bridge cannot sign in to PlayStation account <id>: renew its token`. A refusal must be its own when every account has finished a poll since the newest refusal, so no refusal belongs to an unfinished poll, or when the refusals while running are at least as many as the accounts, more than the unfinished polls of the other accounts, one each, can hold. The query counts only finished polls, so the state message of a poll whose availability is not logged yet counts for nothing. Otherwise the summary says `a PlayStation account`, because the log does not say which account PlayStation refused: the bridge publishes apart from its polls, so the order of the messages does not tell. This happens when polls of more than one account failed, and for up to one poll cycle at the start of a loss, while the refusal can still belong to another account's unfinished poll. Restart the bridge, and `PlayStationSignInLost` names each account whose sign-in PlayStation refuses at start. In Home Assistant, the account's MQTT device `PSN <username>` publishes on `ps5-mqtt/account/<id>`.
- **The logs vmalert** (`logs`, `vmalert-logs.yaml`). vmalert reads one data source, so the LogsQL rules get their own vmalert, on VictoriaLogs (`vlsingle`). It selects only VMRules with the label `home-ops/rule-engine: logs`, and the main `vmalert` skips them. Their groups need `type: vlogs`: without it the operator reads the expression as MetricsQL, rejects the VMRule, and no vmalert loads it. It writes and restores its alert state on the main VMSingle, so a restart keeps the `for:` timer and the Alert history dashboard records these alerts. It sends to the same Alertmanager. Its scrape job `vmalert-logs` makes `TargetDown` and `VMAlertRuleErrors` cover it. While VictoriaLogs is down, every evaluation fails and `VMAlertRuleErrors` fires after 10 minutes.
- **Limits.** The rules match upstream's log text, so an image that rewords it silences them. `apps/alerting/tests/ps5-bridge-log.json` holds the lines. VictoriaLogs keeps 14 days, fewer when it reaches its disk limit, so a bridge that runs that long after a failed start without restarting resolves `PlayStationSignInLost` while the account is still lost. The startup probe restarts a start that has no web server after 5 minutes, and `KubePodCrashLooping` covers a bridge that keeps failing to start. Both rules order the lines with `running_stats`, which in VictoriaLogs v1.54 sorts `_time` as text and does not ask for it, so the rules turn `_time` into microseconds and sort by it first (see the comment in the rule file). While a second account's polls also fail, the summary names no account, and the alert keeps its hour. When the messages of two failing accounts overlap, the row can start a moment early, at the other account's failed poll in the same cycle. When another account's poll that ended within 2.5 seconds of the last refusal failed, as when its polls fail with other errors right after the refused account's, the row can end up to one poll after the refused account's first good poll. The 2.5 seconds assume that the broker returns a poll's availability within them and that a poll of the next round ends later: a slower round keeps the row up to one poll longer, and a slower broker can end the row early when the messages of two failing accounts overlap, which starts the hour over. The Alert rules page in Grafana does not list these rules, see [Alerts in Grafana](#alerts-in-grafana).
- **Unit tests.** `apps/alerting/scripts/test-log-rules.sh` (`yarn nx test alerting`, needs Docker) checks that vmalert loads the group and runs both expressions against a real VictoriaLogs on the bridge's own log lines (`apps/alerting/tests/ps5-bridge-log.json`, from production and from the bridge image against a stand-in for PlayStation). For `PlayStationSignInLost` it reads every sequence of 1 to 3 starts, each a crash before the sign-in, a stall after the first account's token or refusal, or either of two accounts signed in or lost, at every moment that matters, against the answer the rule sentence gives: the accounts refused at the newest start that finished its sign-ins or at any start after it, each from the moment its refusal is logged. For `PlayStationSignInFailing` it reads every failure of 1 to 90 minutes, of either of two accounts, with a poll every minute and every 5 seconds, while the other account's polls sign in or fail with presence errors, at every evaluation, between the two lines of its first, a middle and its last refused poll, and between the first good poll and the other account's next poll: each has one row while the refused account's newest finished poll in the last 5 minutes failed, and after the last refusal while an account whose first poll since it ended within 2.5 seconds of it has had no good poll and fewer than two polls since it, counting the failed polls of every failing account. In these failures the rule's `for:` fires only when the sign-in stayed lost for an hour, over the evaluations from the first refused poll's end to the refused account's first good poll. Beside an account whose failed poll ends 150 ms after the refused one's, the wait ends at that account's next poll, 150 ms after the good poll, and no evaluation of these failures falls in between. In production an evaluation can fall there, so a failure whose recovery is not yet clear can still fire, as While running says. The failures of 1 to 3, 5, 10, 30, 58 to 62 and 90 minutes fail each account in turn, so the refused account polls before and after the other one, and are read the same way with MQTT messages 100 ms late, which brings the availability of the other account's good poll after the refusal. While the row is there, the summary's query lists the accounts whose polls failed once a refusal must be the named account's own, and none before: the refused account alone beside an account that signs in, and both accounts beside one with presence errors. With MQTT messages 200 ms late, a refusal comes before the availability of the other account's failed poll: the row starts at that availability, holds through the refused polls and ends when each account that can be the refused one has had a good poll or finished two polls since the last refusal, and the summary's query lists no account until the refused poll finishes. When the other account then signs in before the refused account's next refusal, the row holds across that gap, and the query names the refused account alone once the other account's failed polls have left the 5 minutes. Beside an account that signs in, its state and availability come on either side of the refused poll's end, and the row counts the refused account's polls alone and the summary names it. Refused starts, even 18 in a row and with the other account's first poll failing, a restart, presence errors and a signed-in bridge have no row. When the refused account's polls turn into presence errors beside an account that signs in, the row ends when the first presence-error poll finishes, before the other account's next poll. A start that refuses an account on the second and starts its web server later in that second keeps `PlayStationSignInLost`. A real vmalert then runs both rules every second. A start that refuses an account and then stalls fires `PlayStationSignInLost`, restarts that crash or stall keep it firing since that start, and a start that signs in resolves it. The `PlayStationSignInFailing` summary names the refused account, also while a refused poll's availability comes 3 seconds late, drops the name once the other account's polls fail too while the alert keeps its start, and the refused account's first good poll ends the alert. When a refusal comes before the availability of another failing account's poll and that account then signs in 1.5 seconds before the refused account's next refused poll ends, the alert stays pending since its start, with no account named. `scripts/test-alertmanager.sh` checks, with each rule's labels from the rule file, that the two alerts reach the push only.

## Incidents in Jira

A push says something is wrong. It does not say who is on it or whether it is fixed. So a critical alert, and
a service that is down, also open a work item in the `HO` Jira project (site `smithsimms.atlassian.net`). The
work item is the incident. The push still goes to Home Assistant as before.

**Which alerts open an incident.** Every alert with `severity: critical`, plus any alert labelled
`incident: "true"`. Today that second group is `TargetDown` (a scrape target is down, so the service may be
down) and `LicenseServiceUnreachable` (the license service's public address does not answer), which stay warnings
so their pushes do not change, plus the CI VM rules and the Trivy security rules. To make another rule
open incidents, label it `incident: "true"`. The routes are in `vmalertmanager.yaml`. Warnings and `info` alerts keep today's behavior.

**What the work item holds.** The work item is a `Task` labelled `incident` (the HO project has no Incident
type). Its summary is `[<alertname>] <summary annotation>`, and its priority is High, whatever the alert's severity.
The description holds:

- what is wrong (the `summary` and `description` annotations);
- the alert name and severity, the affected job, instance or node, and when the alert was first seen (UTC);
- a link to the Grafana dashboard (the `dashboard_url` annotation);
- a link to Grafana Explore on the `victorialogs` data source, from 15 minutes before first seen until now;
- a link to the alert in Grafana Alert groups, and the alert's own query in Grafana Explore
  (the second link is vmalert's generator URL, which holds raw JSON, so the template percent-encodes `[ ] { } " |` in it, otherwise a `]` ends the wiki link early and Jira shows broken text);
- a link to a runbook, when the rule has a `runbook_url` annotation;
- every label of the alert.

The log link runs the LogsQL query in the rule's `logs_query` annotation. A rule without one gets
`error OR fail* OR critical OR fault* OR degraded`. VictoriaLogs holds the syslog of Proxmox, Proxmox Backup
Server and TrueNAS, not the logs of the pods in the cluster. For a rule on one of those machines, set
`logs_query` to narrow the link, for example to the machine's `hostname`. The summary and description are
written once. People can edit them without Alertmanager overwriting the text.

**Acknowledged means In Progress.** Move the work item to In Progress (or Verify, which is in the same status
category) and the pushes for that one alert stop. The work item is the only place you do this.

| Work item        | Alert        | What happens                                                                                                                                   |
| ---------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| To Do            | firing       | The push repeats every 4 hours, as today.                                                                                                      |
| In Progress      | firing       | The pushes stop. `incident-ack-sync` keeps a silence on that alert only.                                                                       |
| In Progress      | cleared      | The silence stays, so a recurrence is silent too. The work item stays open: closing an incident is your decision, nothing resolves it for you. |
| Done or Won't Do | still firing | The silence is removed. The pushes resume at the next repeat. The work item reopens to To Do if it was closed in the last 24 hours.            |
| Done or Won't Do | fires again  | A work item closed in the last 24 hours is reopened to To Do. Later than that, a new work item is opened.                                      |

While the alert keeps firing, Alertmanager keeps one work item for it. It finds the work item by a label
(`ALERT{<hash>}`) that it adds, so a repeat notification or a restart of Alertmanager never opens a duplicate. Each alert
is its own work item, because incident alerts are grouped one per alert (`group_by: ["..."]`) for Jira.

**How the acknowledgement reaches Alertmanager.** Alertmanager can create and reopen a work item but it cannot
read its status. `incident-ack-sync` (`incident-sync.yaml`, script in `incident-sync/ack-sync.cjs`) does that
part. A single-replica Deployment runs it as a loop, one iteration a minute (60 s after the last one ends). It asks Jira for the `incident` work items in the In Progress status
category, finds each one's alert through its `alert-fp-<fingerprint>` label, and creates a silence for exactly
that alert (every label, exact match). It removes the silence when the work item leaves In Progress or is gone.
While the alert is not firing the job keeps renewing the silence, so a recurrence stays silent.

- **New incidents land on the board.** Alertmanager creates the work item in the backlog of the HO board,
  where it is easy to miss. Each run also asks Jira's Agile API for the open (not Done or Won't Do) `incident`
  work items in the backlog of board `JIRA_BOARD_ID` (default `100`, the HO board) and moves them onto the board
  (`GET /rest/agile/1.0/board/{boardId}/backlog`, then `POST /rest/agile/1.0/board/{boardId}/issue` with
  `{"issues": [...]}`, 50 per request). Placement does not change the status, so it does not affect the
  acknowledgement. The `jira-user` account needs the **Assign issues** project permission on HO for the move
  (Jira answers 403 "does not have permission to assign issues" without it), on top of Browse, Create, Edit and
  Transition. A failure here is logged and does not stop the silence sync (and the reverse), but the iteration
  still counts as failed, so it does not advance the heartbeat and `IncidentAckSyncFailing` reports it.
- **A silence is a lease.** It lasts 15 minutes and the job renews it. If the job, Jira or the API token
  breaks, the silences run out and the pushes resume. Nothing is muted for good.
  `IncidentAckSyncFailing` warns when the service has not succeeded for 30 minutes.
- **It is a Deployment, not a CronJob.** The Kubernetes CronJob controller logs "object has been modified" for a
  CronJob that runs every minute, and no release up to 1.37 removes that, so a loop in a pod replaces it. Each
  iteration is aborted after 50 s (`ITERATION_TIMEOUT_SECONDS`) and iterations never overlap. A failed iteration
  is logged and the next one runs on schedule. The Jira user and token are mounted from the secret as files and
  read again every iteration, so a rotated token applies within a minute. `/healthz` is the liveness probe: it
  fails when the loop has stopped ticking and the kubelet restarts the container. `/metrics` (port 9100, scraped
  as the vmagent job `incident-ack-sync`) exposes `incident_ack_sync_last_success_timestamp_seconds`, which starts
  at the process start time, plus `incident_ack_sync_runs_total` and `incident_ack_sync_failures_total`.
  `IncidentAckSyncFailing` compares the heartbeat with the clock, and `TargetDown` reports a service that cannot
  be scraped. Look at its logs with `kubectl logs deploy/incident-ack-sync -n default`.
- **The silences are visible.** Grafana, Alerting, Silences lists them. Each is created by `incident-ack-sync`
  and its comment names the work item. Do not edit or expire them there, the job puts them back.
- **A silence mutes the alert in every receiver.** An acknowledged alert does not update its work item either,
  which is what you want while you are working it.

### Why this design

The request was one work item per incident, no duplicates while it stays open, an acknowledgement that stops
the repeats, and pushes that resume when the work item is resolved while the alert still fires.

- **Alertmanager's own Jira receiver (`jira_configs`) opens the work item.** It searches for the alert's work
  item, updates it, reopens it after it was closed and opens a new one otherwise. It is part of Alertmanager,
  which the cluster already runs (v0.34 from the operator, the receiver needs v0.33 or later), so there is no
  extra service to run.
- **Not jiralert.** The `prometheus-community/jiralert` adapter does the same job, but the project was deprecated
  in April 2026 (its last release is 1.4.1) because Alertmanager gained this receiver. It would be a dead
  dependency.
- **Not a Jira automation rule.** An incoming webhook rule would have to be created by hand in Jira, cannot be
  tested here, and keeps the rules out of git.
- **The status sync is the one extra piece.** No Alertmanager setting reads Jira, so a small job copies the
  status over. It reads Jira and writes silences, so it needs no inbound access from the internet and, if it
  fails, it fails towards more pushes and not fewer.
- **Silences, not a changed route.** A silence is how Alertmanager already says "do not notify for this alert".
  It leaves the alert firing in Grafana and the push unchanged for every other alert.

### Setup

The Jira user and API token go in the `alertmanager-receivers` item, next to the two receiver URLs, and sealed
the same way (see [One-time setup](#one-time-setup)).

1. In Jira, create (or reuse) the user that the work items are reported by. It needs Browse Projects, Create
   Issues, Edit Issues and Transition Issues in `HO`. Create an API token for it at
   `https://id.atlassian.com/manage-profile/security/api-tokens`. Atlassian API tokens expire after at most a
   year, so note the date.
2. Add the two fields to the 1Password item `alertmanager-receivers` in the `home-ops` vault.
   If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
   `unset OP_SERVICE_ACCOUNT_TOKEN` first.

   ```sh
   export OP_VAULT=home-ops
   yarn nx g @ha/secrets:1password
   op item edit alertmanager-receivers --vault "$OP_VAULT" \
     'jira-user=<Atlassian account email>' \
     'jira-api-token=<API token>'
   ```

3. Seal and commit, as in step 1 of One-time setup: `yarn nx g @ha/secrets:seal production`.

Until the secret has both fields, the receiver cannot open work items and the `incident-ack-sync` pod stays in
`ContainerCreating`. Pushes to Home Assistant are not affected.

### Tests

`yarn nx test alerting` runs, from `apps/alerting` (it needs Docker):

- the unit tests of `ack-sync.cjs` (what it silences, renews and removes, that it changes nothing when Jira
  is unreachable, that it moves backlog incidents onto the board and tolerates a board API error, and the loop:
  the heartbeat and counters, the per-iteration timeout, credentials read again every iteration and the
  liveness check);
- `amtool` against `vmalertmanager.yaml`: the config loads, each kind of alert reaches the right receivers
  (a critical alert and `TargetDown` both reach Jira and Home Assistant, a warning only Home Assistant), and the
  work item's summary, priority, labels and description render for a sample alert;
- `vmalert-tool` tests of `TargetDown`, `IncidentAckSyncFailing`, `DoorLockUnavailable`, `LicenseServiceUnreachable`, `EtcdBackupStale`, `EtcdBackupMissing`,
  `VeleroBackupStale`, `VeleroBackupMissing`, `HomeAssistantDatabaseBackupStale`, `HomeAssistantDatabaseBackupMissing`,
  `ProcessRestartingTooOften` (a planned rollout counts as one restart, in whatever order the readings of the old and
  new pods arrive, and three restarts in 30 minutes fire),
  `VMAgentDroppingData` and `VMAgentQueueDroppingData` (a rollout does not fire them for data dropped long before, and
  data dropped around it fires one alert, whichever pod dropped it), `VMAgentRemoteWriteRetries` and
  `VMAgentScrapeErrorsHigh` (a rollout does not restart their 15 minute timer);
- `vmalert-tool` tests of `VLAgentDroppingData` and `VLAgentQueueDroppingData` (each names vlagent and its node, a
  vlagent restart and its new address keep it one alert, and vmagent's full queue fires only `VMAgentQueueDroppingData`);
- `vmalert-tool` tests of `VLAgentRemoteWriteRetries` (it fires after 15 minutes of failed writes, also on a node that
  logs almost nothing, while other writes succeed and when the connection hangs, a vlagent restart does not restart the
  timer, and a refusal of 12 minutes stays quiet, also while the queue drains for minutes after it);
- two vmagents at once on the scrape job vmagent has for itself, as in a rolling update: none of their counters goes
  down within a series, and the series that tell when vmagent started stay shared;
- the LogsQL rules `PlayStationSignInLost` and `PlayStationSignInFailing` against a real VictoriaLogs, on the PS5
  bridge's own log lines, and `PlayStationSignInLost` in a real vmalert (see
  [PS5 bridge PlayStation sign-in](#ps5-bridge-playstation-sign-in)).

### Limits

- **An acknowledged incident stays silenced until you move it out of In Progress.** The silence also mutes the
  resolved push and any recurrence (a flapping service stays quiet). The job renews the silence while the work item
  is In Progress, whether or not the alert is firing, and removes it once the work item is Done, Won't Do, back
  in To Do or gone. The work item is the record, not the push.
- **The pushes resume at a repeat, not at once.** When you close a work item for an alert that still fires,
  Alertmanager notifies again 4 hours after its last push, or within 5 minutes if that is already past.
- **Alertmanager rewrites some fields on update.** Each update sets the labels and the priority again. A label
  you add by hand, or a priority you change, is reset the next time the alert notifies (a work item you lower
  from High goes back to High). Alertmanager v0.34 has no `enable_update: false` for the priority, unlike the
  summary and description. Do not remove the
  `incident` and `alert-fp-` labels: the sync cannot see the work item without them.
- **Closing as Won't Do reopens it too.** The work item reopens within 24 hours of any Done status. To stop an
  alert for a real reason, fix the rule or create a silence of your own in Grafana.
- **An alert whose labels change opens a new work item.** The work item is tied to the alert's full label set.
  A rule whose labels change between firings (a pod name, for example) opens a new work item for each firing.
  The critical rules and `TargetDown` use stable labels.
- **Alertmanager keeps its state in memory.** After a restart it forgets which alerts it notified, so open
  incident alerts push once more, and the silence of an incident whose alert is not firing is forgotten until
  that alert fires again. The job recreates the silences of firing alerts within a minute.

## Alerts in Grafana

Rules stay in git (`VMRule` objects, tested with `vmalert-tool`) and vmalert and Alertmanager keep doing the
work. Grafana's Alerting menu shows them, and rules and contact points are read-only there, on `https://grafana.smith-simms.family`:

- **Alert rules** (Alerting > Alert rules, "Data source-managed" section) lists every rule of the main vmalert (all but `StorageLinkDown`, see [Storage link](#storage-link), and the PS5 bridge's LogsQL rules, see below) with its
  state: firing, pending (the `for:` timer is running) or normal. Open a rule for its query and graph, its
  instances (labels and when it became active) and its `summary` and `description`. It is read-only: rules
  are edited in git. It works through the `victoriametrics` data source (`type: prometheus`, `manageAlerts`
  on): Grafana asks VMSingle for `/api/v1/rules`, and VMSingle forwards it to vmalert because of
  `vmalert.proxyURL` in `deployments/base/metrics/vmsingle.yaml`. Without that flag VMSingle answers with an
  empty list and the page looks empty, with no error.
  - A group's name in the list is the path of the rule file the operator generated, followed by the group name.
  - Watchdog always fires and counts as firing. Hide it with the search `label:severity!=none`.
  - Do not create rules with "New alert rule" or "New recording rule" on that page. They would be Grafana-managed
    rules, which are not used here and send no notifications (`handleGrafanaManagedAlerts: false`).
  - Keep the data source `type: prometheus`. Grafana only reads rules from `prometheus` and `loki` data sources,
    not from the VictoriaMetrics plugin type.
- **Alert groups** and **Silences** (the `alertmanager` data source in
  `deployments/base/grafana/helm-release.yaml`) show what is firing now, with the full summary, description,
  labels and start time, and the silences. A silence can be created or expired here and goes to Alertmanager.
  Contact points, notification policies and templates are read-only, they are in `vmalertmanager.yaml`.
  Alert groups is what the push opens.
- **See source** on an alert in Alert groups opens Grafana Explore on the `victoriametrics` data source with the
  rule's expression, over a range that starts an hour before the alert became active. vmalert builds the link
  from `external.url` and `external.alert.source` in `vmalert.yaml`. The Explore link names the data source
  (`victoriametrics`), so keep that name stable too, like the `alertmanager` name below. For the PS5 bridge's
  LogsQL rules the link opens Explore on the `victorialogs` data source instead (`vmalert-logs.yaml`).

### Alert history

Grafana's own alert state history only records Grafana-managed rules, so it shows nothing for vmalert rules.
What fired in the past, except `StorageLinkDown` (its state is written to the second store only, see [Storage link](#storage-link)), stays on the `Alert history` dashboard at
`https://grafana.smith-simms.family/d/alert-history`:

- **Alert history** (`deployments/base/grafana/dashboards/alert-history.json`) shows what fired over a time
  range. vmalert writes alert state to VictoriaMetrics as the `ALERTS` and `ALERTS_FOR_STATE` series. They
  carry labels only (plus an `alertgroup` label), so the dashboard has no summary or description: the alert
  names in its table link to Alert groups filtered to that alert, and the dashboard links back to the list.
  Watchdog is left out.
  - The state timeline is `ALERTS{alertstate="firing"}` per alert name and severity.
  - The table has one row per alert label set. First fired and Last firing are `tfirst_over_time` and
    `tlast_over_time` of the firing series, so a row that fired twice spans the gap between. Time firing is
    `duration_over_time` with a 2 minute gap limit, so it adds up only the time the alert was firing.
  - Firings counts how many times an alert started firing. `ALERTS_FOR_STATE` holds the time the alert became
    active, which is a new value for every firing, so the count is `distinct_over_time` of it, kept to the
    series that are firing. The bar gauge sums the same count by alert name.
  - History goes back as far as the VictoriaMetrics retention (two years).

## One-time setup

### 1. Put the receiver URLs in 1Password and seal them

No receiver values are committed. Alertmanager mounts the `alertmanager-receivers` secret, which does not
exist until you seal and commit it, so its pod waits (`ContainerCreating`) until you do. Until then
`alerting`, and `pve-expected-nodes` which depends on it, are not Ready; `metrics` and `grafana` are unaffected. `alerting` turns Ready once the sealed
`alertmanager-receivers` file is committed. This uses the same path as the other app secrets (for example `grafana-admin`): the names are
registered in `packages/configuration-1password`, the values live in 1Password, and the `seal` generator
writes the SealedSecrets.

1. Pick a long random webhook id (for example `openssl rand -hex 24`) and take the ping URL from the
   Healthchecks.io check (step 3).
2. Scaffold the 1Password item (safe to re-run, existing values are never overwritten).
   If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run
   `unset OP_SERVICE_ACCOUNT_TOKEN` first.

   ```sh
   export OP_VAULT=home-ops
   yarn nx g @ha/secrets:1password
   ```

3. Fill in the first two fields of the item `alertmanager-receivers`. The Jira user and token are added in
   [Incidents in Jira, Setup](#setup):

   ```sh
   op item edit alertmanager-receivers --vault "$OP_VAULT" \
     'home-assistant-webhook-url=http://home-assistant.default.svc.cluster.local:8123/api/webhook/<webhook id>' \
     'healthchecks-ping-url=https://hc-ping.com/<check uuid>'
   ```

4. Seal and commit the result. The generator rewrites every sealed secret and the
   `kustomization.yaml` in `infrastructure/<env>/secrets`, so expect all of those files to change:

   ```sh
   yarn nx g @ha/secrets:seal production
   ```

### 2. Home Assistant

Everyone who should be alerted needs the phone app with notifications allowed. Alerts go through the
Home Assistant script `script.notify_via_control4`, which sends the phone notification to the family
members. It is the single place that decides which app delivers the push: today the Home Assistant iPhone
app, and at the Control4 cutover only this script changes to the Control4 mobile app. The automation
below does not change. No notify group is needed.

Add this automation (UI: Settings, Automations, Create, Edit in YAML). Replace `<webhook id>` with the id
from step 1. Alertmanager reaches Home Assistant through the in-cluster service, so `local_only` can stay on.

If the automation already exists, edit it instead of pasting it again. A second paste creates a duplicate
id, and Home Assistant silently ignores it (`ID alertmanager_push already exists`), so your change never runs.

```yaml
alias: Alertmanager push
id: alertmanager_push
mode: queued
max: 10
triggers:
  - trigger: webhook
    webhook_id: <webhook id>
    allowed_methods: [POST]
    local_only: true
variables:
  grafana: https://grafana.smith-simms.family
  severity: "{{ trigger.json.commonLabels.severity | default('warning') }}"
  firing: "{{ trigger.json.alerts | selectattr('status', 'eq', 'firing') | list }}"
  resolved: "{{ trigger.json.alerts | selectattr('status', 'eq', 'resolved') | list }}"
  alerts: "{{ firing + resolved }}"
  names: "{{ alerts | map(attribute='labels.alertname') | unique | list }}"
  truncated: "{{ trigger.json.truncatedAlerts | default(0) | int }}"
  security_group: "{{ trigger.json.groupLabels.alertname | default('') if trigger.json.commonLabels.category | default('') == 'security' else '' }}"
  title: >-
    {%- if firing | count > 0 -%}
    {{ severity | upper }}: {{ firing[0].annotations.summary }}{% if firing | count > 1 %} (+{{ firing | count - 1 }} more){% endif %}
    {%- else -%}
    ✅ Resolved: {{ resolved[0].annotations.summary }}{% if resolved | count > 1 %} (+{{ resolved | count - 1 }} more){% endif %}
    {%- endif -%}
  message: |-
    {% if truncated > 0 and trigger.json.commonLabels.category | default('') == 'security' -%}
    {{ truncated }} additional alerts omitted.
    {% endif -%}
    {% for a in firing -%}
    • {{ a.annotations.summary }}
    {% endfor -%}
    {% for a in resolved -%}
    ✅ Resolved: {{ a.annotations.summary }}
    {% endfor -%}
  details: >-
    {{ grafana }}/alerting/groups?alertmanager=alertmanager{% if names | count == 1 %}&queryString={{ ('alertname="' ~ names[0] ~ '"') | urlencode }}{% endif %}
  dashboard: >-
    {{ alerts | map(attribute='annotations.dashboard_url') | reject('undefined') | select | first | default('') }}
  logs_from: >-
    {{ (((alerts | map(attribute='startsAt') | map('as_timestamp') | min) - 900) | int) * 1000 }}
  logs_to: >-
    {%- if firing | count > 0 -%}now{%- else -%}
    {{ (((resolved | map(attribute='endsAt') | map('as_timestamp') | max) + 300) | int) * 1000 }}
    {%- endif -%}
  logs_namespaces: "{{ alerts | map(attribute='labels.namespace', default='') | unique | list }}"
  logs_pods: "{{ alerts | map(attribute='labels.pod', default='') | unique | list }}"
  logs_units: "{{ alerts | map(attribute='labels.unit', default='') | unique | list }}"
  logs: >-
    {{ grafana }}/d/logs/logs?orgId=1&from={{ logs_from }}&to={{ logs_to }}
    {%- if logs_namespaces | count == 1 and logs_namespaces[0] %}&var-namespace={{ logs_namespaces[0] | urlencode }}{% endif %}
    {%- if logs_pods | count == 1 and logs_pods[0] %}&var-pod={{ logs_pods[0] | urlencode }}{% endif %}
    {%- if logs_units | count == 1 and logs_units[0] %}&var-app={{ logs_units[0] | urlencode }}{% endif %}
  buttons: >-
    {{ [{'action': 'URI', 'title': 'Details', 'uri': details}] + ([{'action': 'URI', 'title': 'Dashboard', 'uri': dashboard}] if dashboard else []) + [{'action': 'URI', 'title': 'Logs', 'uri': logs}] }}
actions:
  - action: script.notify_via_control4
    data:
      recipients: [andrew, dorri]
      title: "{{ title }}"
      message: "{{ message }}"
      critical: "{{ severity == 'critical' and firing | count > 0 }}"
      url: "{{ details }}"
      actions: "{{ buttons }}"
      tag: "alertmanager-{{ severity }}{% if security_group %}-{{ security_group }}{% endif %}"
      thread: alertmanager
```

The push is kept short on purpose (iOS shows about four lines collapsed), and the detail is one tap away:

- **Title and body.** The title names what is wrong (`CRITICAL: <first summary> (+2 more)`). The body is one
  `summary` line per alert. No descriptions or start times.
- **Tap.** Opens Grafana, Alerting, Alert groups, on the `alertmanager` data source (the in-cluster
  VMAlertmanager, provisioned in `deployments/base/grafana/helm-release.yaml`). That page lists every firing
  alert with its full summary, description, labels and start time. When all alerts in the push share one
  `alertname`, the link filters to it (`queryString=alertname="<name>"`, URL-encoded by the template).
  Otherwise it is the unfiltered list. The `alertmanager` parameter is the data source name, not its uid, so
  do not rename the data source.
- **Buttons.** `Details` opens the same alert groups page. `Dashboard` opens the first alert's `dashboard_url`
  and is left out when no alert has one. `Logs` opens the [Logs dashboard](../logs/README.md#logs-dashboard) on the time frame of the
  alerts, so the log lines from when it fired are one tap away.

`script.notify_via_control4` documents `actions` as a list of `{action, title}`. The companion app opens a
link from a button only when the action is `URI` and carries a `uri`, so the script must pass `uri`
through, along with `action` and `title`, unchanged to the notify call. The automation sends:

```yaml
actions:
  - action: URI
    title: Details
    uri: https://grafana.smith-simms.family/alerting/groups?alertmanager=alertmanager&queryString=alertname%3D%22KubePodCrashLooping%22
  - action: URI
    title: Dashboard
    uri: https://grafana.smith-simms.family/dashboards?query=Kubernetes
  - action: URI
    title: Logs
    uri: https://grafana.smith-simms.family/d/logs/logs?orgId=1&from=1794922200000&to=now&var-namespace=default&var-pod=web-1
```

and the script must hand them to the phone notification as `data.actions`, next to `data.url` (the tap
target, from the script's `url` field):

```yaml
action: notify.mobile_app_<phone>
data:
  title: "{{ title }}"
  message: "{{ message }}"
  data:
    url: "{{ url }}"
    actions: "{{ actions }}"
```

If the script drops the `uri` key, the buttons show but do nothing. The script lives in Home Assistant, not
in this repo, so check that it passes `uri` before relying on the buttons.

### 3. Healthchecks.io (one check)

Create one check named `home-ops monitoring stack`:

- Period: 5 minutes. Grace time: 5 minutes. (The Watchdog is resent about every 5 minutes, see
  `repeat_interval` in `vmalertmanager.yaml`. Change them together.)
- Integrations: email, plus any free SMS integration Healthchecks.io offers on your plan.
- Copy the ping URL into `healthchecks-ping-url` in step 1.

At most a few more checks (for example backup jobs that ping on success) are expected.

## Verify end to end

1. After Flux applies, the `vmalert`, `vmalertmanager` and `vmrules` objects should be ready:
   `kubectl get vmalert,vmalertmanager,vmrule -n default`.
2. Healthchecks.io: the check turns green within about 5 minutes of sealing the real ping URL. Proves
   vmalert, VMSingle, Alertmanager and the outbound path.
3. Push a test alert straight into Alertmanager (proves routing, the webhook and the automation):

   The command is on the alerting page in the Home Ops Private docs space.

   After the 30 second group wait, every recipient gets a critical push. It resolves by itself about
   5 minutes later and sends a resolved push. Use `severity: warning` to see the non-critical push.
   Tapping the push, or its `Details` button, opens Grafana's Alert groups page filtered to `TestAlert`
   with the full description. Add a `dashboard_url` annotation to see the `Dashboard` button.

4. Exporters and dashboards: `kubectl get pods -n default -l app.kubernetes.io/name=prometheus-node-exporter`
   and `-l app.kubernetes.io/name=kube-state-metrics` should be Running, the `node-exporter` and
   `kube-state-metrics` jobs should be up in the vmagent targets page, and each dashboard in the
   Kubernetes / Views set and Node Exporter Full should show data.

5. TrueNAS: `kubectl get vmrule truenas truenas-health -n default` should list both, and the `truenas-*` groups should list on the vmalert rules page with no errors. The `TrueNAS` dashboard in Grafana should show data in every panel, including the `Pool and disk health` row. A series that never arrives (a family the host does not report) leaves its panel empty.
6. TrueNAS health alerts, end to end: the test that leaves the real pool alone is on the alerting page in the Home Ops Private docs space. Also check that the health job is alive: `truenas_health_push_timestamp_seconds` in Grafana Explore should be less than 2 minutes old.

7. Proxmox Backup Server: `kubectl get vmrule pbs -n default` should list it, and the `pbs-*` groups should list on the vmalert rules page with no errors. Check that the `Proxmox Backup Server` dashboard shows fresh samples for the PBS host and `main` datastore capacity. The datastore throughput and IOPS panels show data only for datastores that report block-device metrics. The end to end test that leaves real backups alone is on the same private page. Also check that the health timer is alive: `pbs_health_push_timestamp_seconds` in Grafana Explore should be less than 10 minutes old.

8. Failure path: the dead-man's switch test is on the same private page.
9. Grafana sees the rules. Through a port-forward to `svc/vmsingle-vmsingle` (8428), `curl -s localhost:8428/api/v1/rules`
   should list the rule groups (an empty `groups` list means `vmalert.proxyURL` is missing or vmalert is down), and
   Alerting > Alert rules should show the "Data source-managed" groups with Watchdog firing. On Alert groups, "See
   source" on an alert opens Explore with the rule's expression.
10. The PS5 bridge's sign-in rules. Through a port-forward to `svc/vmalert-logs` (8080), `curl -s localhost:8080/api/v1/rules`
    should list the `ps5` group with both rules and no `lastError`, and `curl -s localhost:8080/api/v1/alerts` should list
    no alert while the bridge is signed in.

## Known limits

- Single node cluster: if the node dies, vmalert dies with it. Only the Watchdog (Healthchecks.io) can
  report that, so a node outage arrives as the Healthchecks.io email or SMS rather than a push.
- Alertmanager keeps silences and notification history in memory. A restart forgets them, including silences
  created in Grafana. `incident-ack-sync` recreates its own silences once the alert fires again.
- `StorageLinkDown` is not on the Alert rules page or the Alert history dashboard, see [Storage link](#storage-link).
- The PS5 bridge's LogsQL rules are not on the Alert rules page: Grafana reads rules from the `victoriametrics` data
  source, which lists the main vmalert's only. Read their state from the logs vmalert's `/api/v1/alerts`
  (`svc/vmalert-logs`, port 8080). Alert groups, the push and the Alert history dashboard show them like any other.
- The Alert rules page and its source links depend on VMSingle (`vmalert.proxyURL`) and vmalert being up. If
  vmalert is down the page shows an error for the data source, while Alert groups keeps working.
- The alert source link uses the production Grafana URL (`external.url`), like the
  `dashboard_url` annotations in the rules.
- If Home Assistant is down, pushes fail (`AlertmanagerNotificationsFailing` is visible in Grafana).
  Healthchecks.io is independent of Home Assistant.

## Trivy security findings

The Trivy security rules notify on fixable Critical image vulnerabilities, Critical image secrets, High private keys, and Critical configuration and RBAC findings. Reviewed fixable image vulnerabilities are paused per image and CVE until a date (31 January 2027 for Home Assistant and Z-Wave JS UI; 31 March 2027 for the control plane, etcd, CoreDNS, Flannel, Flux kustomize-controller and PostgreSQL), so only the findings not listed still alert until then. Security incidents follow the existing Jira route and a normal Home Assistant push route with a 24-hour repeat. A two-hour firing hold bridges report refreshes. The complete absence of image vulnerability reports also alerts; it does not detect one missing workload report.

The operator, dashboard, per-check RBAC exceptions, reviewed image pauses, the example-key ignore and private-image credential procedure are documented in [Trivy Operator](../../../infrastructure/base/trivy-operator/README.md). The Home Assistant automation above gives each security alert name its own notification tag and puts the count of omitted alerts first in a security push.
