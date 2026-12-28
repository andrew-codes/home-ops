# Home guard

A device on the home network that sets a route through the Kubernetes node (`k8s-main`) as its gateway used to reach every pod address, every Service address and the tailnet gateway's address, because the node forwards. That skipped the tailnet and its access rules, and reached ports such as the Home Assistant database. The home guard closes that path with one nftables rule on the node. A DaemonSet that Flux runs loads it. The rule covers routed IPv4 unicast traffic; it does not filter multicast, broadcast or IPv6.

## The rule

[`guard.nft`](guard.nft) is the table `home_guard`, one chain in the `prerouting` hook at priority `raw`:

| Line                                           | Drops                                                                                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `iifname "eth*" fib daddr type unicast`        | a packet from the home network (`eth0`) for any address that is routed and is not the node's own           |
| `iifname "en*" fib daddr type unicast`         | the same from the storage network (`enp6s19`)                                                              |
| `iifname "eth*" udp dport 8472`                | Flannel's tunnel port, because a device that speaks it would reach the pod network without an address match |

The rule sits at `raw` because kube-proxy rewrites a Service address to a pod address at `nat` prerouting, after it. A rule in the `forward` hook sees the pod address and also cuts the node ports, MQTT and the log and metric shippers that pods reach through them. Pods arrive on `veth*` and `cni0`, which neither pattern matches. The node's own addresses are `local`, not `unicast`: Home Assistant, the node ports, the Kubernetes API, SSH and iSCSI to the NAS keep working. Broadcast and multicast are not `unicast` either, so mDNS and ARP-adjacent traffic are untouched.

Never restart `nftables.service` or flush the ruleset to change it. Kubernetes keeps its own tables, and removing them left node ports refusing connections for about 35 seconds in a test.

## The DaemonSet

[`daemonset.yaml`](daemonset.yaml): host network, only `NET_ADMIN`, `system-node-critical`, a read-only file system and the Flannel image pinned by digest, which carries `nft`, `nc` and a shell. [`start.sh`](start.sh) is the entry point:

0. It removes any `/dev/home-guard-ready`. `/dev` is made for each container, so a container the kubelet restarts never inherits its predecessor's marker.
1. It tries a TCP connection to `ghcr.io:443`, the registry Flux pulls its artifact from.
   If a container was killed without `TERM`, its table is still loaded. When that first try fails with such a table in place, the guard lifts the table once and tries again, so it can tell a faulty old rule from a registry outage. The node is unfiltered from then until step 2 loads the rule.
2. It loads `guard.nft`. A rule file that does not load exits with an error and leaves no table.
3. It tries the connection again, whatever the first answer was. If it answered before and not after, it removes the rule, says whether the removal worked and exits with an error, so a wrong rule cannot cut the node off from the fix. Kubernetes restarts the pod, which does the same again.
4. It writes `/dev/home-guard-ready`, which means the rule is loaded and the rollback check is done, not that the registry answers. The startup probe waits for that file before the liveness probe starts, and the readiness probe needs it and the table.
5. On stop (`TERM`), including during either registry check, it removes the rule. Removal is one atomic `nft` step (declare the table, delete it), so it works whether or not the table exists, and it exits non-zero if it fails.

The liveness probe runs `nft list table ip home_guard` every 10 seconds, so a table deleted by hand is back within about 10 seconds. A rule loaded by this pod survives restarts of kube-proxy and Flannel, which do not touch other tables. After a node restart the table is loaded again when the pod starts, which is early because the pod is `system-node-critical` and needs no pod network. In a test cluster the way in stayed shut through one node restart.

## Recovery after a forced exit

A container killed without `TERM` leaves its `home_guard` table loaded, so a wrong rule could keep cutting the node off from the registry that holds the fix. The next start therefore does this, only when a table is already loaded and the first registry check fails:

1. It deletes the `home_guard` table, and nothing else. The node's other firewall rules are not touched, so this is not a way to disable node filtering as a whole.
2. It checks the registry again. From the deletion until it loads `guard.nft`, routed packets from the home network are not filtered.
3. It loads the rule and goes on with the second check and the rollback described above.

A retained table that lets the registry answer is never lifted: the table stays loaded through the first check, and loading the rule replaces it in one step. `TERM` during any of these checks removes the table and exits, as in step 5 above.

## Alert

`HomeGuardNotReady` ([`deployments/production/alerting/home-guard-vmrules.yaml`](../../../deployments/production/alerting/home-guard-vmrules.yaml)) fires when the pod has not been ready for 15 minutes.

## Undo

Revert the pull request that added it. The `default` Kustomization in the `default` namespace applies Git, so Flux prunes the `home-guard` Kustomization and its DaemonSet, the pod gets `TERM` and removes the rule within a second.

If Flux cannot do that, stop the writer before the table, or the pod's liveness check loads the rule again and Flux recreates what you delete:

1. `flux suspend kustomization home-guard -n default`, so Flux stops recreating the DaemonSet.
2. `kubectl -n home-guard delete daemonset home-guard`. The pod removes the table on `TERM`.
3. `kubectl -n home-guard get pods` shows no pod. Only then, if `nft list table ip home_guard` on the node still shows the table, run `nft delete table ip home_guard` as root, over SSH or the console in Proxmox.

Then merge the revert. The parent prunes the suspended Kustomization, so there is nothing to resume. Run `flux resume kustomization home-guard -n default` only if you keep the guard.

## Check it

Tests: `yarn nx test resource-k8s`. They run the rule file and `start.sh` in a container with no network and its own process tree (the Flannel image the guard uses, with `NET_ADMIN` and `SYS_ADMIN` in that container only and Docker's standard syscall filter), where a device on the home network, one on the storage network and a pod send packets. Nothing on the machine running the tests changes, and no host security setting is relaxed. The rendered DaemonSet is also run under docker, where docker stands in for the kubelet.

On the live node, from a device on the home network that has a route through the node, a connection to a pod, Service or tailnet gateway address gets no answer, while a node port, Home Assistant and `kubectl` do. Before the guard, a test that sent one connection request per address to the node's network card got an answer from all 10 cluster addresses: 3 pod addresses, 6 Services and the tailnet gateway.

## A second node

Open UDP port 8472 between the nodes first. See [Adding a worker node](../../../resources/k8s/README.md#adding-a-worker-node).

## Not covered

- The router's own routes and firewall rules.
- Node ports stay open to the home network, including the metrics store.
- The NAS answers at its own address on the home network; the guard only closes the way through the node.
