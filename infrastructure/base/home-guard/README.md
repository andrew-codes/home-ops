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

1. It tries a TCP connection to `ghcr.io:443`, the registry Flux pulls its artifact from.
2. It loads `guard.nft`. A rule file that does not load exits with an error and leaves no table.
3. It tries the connection again. If it answered before and not after, it removes the rule and exits with an error, so a wrong rule cannot cut the node off from the fix. Kubernetes restarts the pod, which does the same again.
4. It writes `/run/guard/ready`. The startup probe waits for that file before the liveness probe starts, and the readiness probe needs it and the table.
5. On stop (`TERM`), including during a registry check, it removes the rule and exits non-zero if it cannot.

The liveness probe runs `nft list table ip home_guard` every 10 seconds, so a table deleted by hand is back within about 10 seconds. A rule loaded by this pod survives restarts of kube-proxy and Flannel, which do not touch other tables. After a node restart the table is loaded again when the pod starts, which is early because the pod is `system-node-critical` and needs no pod network. In a test cluster the way in stayed shut through one node restart.

## Alert

`HomeGuardNotReady` ([`deployments/production/alerting/home-guard-vmrules.yaml`](../../../deployments/production/alerting/home-guard-vmrules.yaml)) fires when the pod has not been ready for 15 minutes.

## Undo

Revert the pull request that added it. Flux prunes the DaemonSet, the pod gets `TERM` and removes the rule within a second.

If Flux cannot do that, stop the writer before the table, or the pod's liveness check loads the rule again and Flux recreates what you delete (the parent Kustomization `default` rebuilds a deleted `home-guard` Kustomization from Git):

1. `flux suspend kustomization home-guard`
2. `kubectl -n home-guard delete daemonset home-guard`. The pod removes the table on `TERM`.
3. Only if `nft list table ip home_guard` on the node still shows the table, run `nft delete table ip home_guard` as root, over SSH or the console in Proxmox.

Then revert the pull request and `flux resume kustomization home-guard`.

## Check it

Tests: `yarn nx test resource-k8s`. They load the rule file and `start.sh` into a throwaway network namespace and send packets from a device on each network.

On the live node, from a device on the home network that has a route through the node, a connection to a pod, Service or tailnet gateway address gets no answer, while a node port, Home Assistant and `kubectl` do. Before the guard, a test that sent one connection request per address to the node's network card got an answer from all 10 cluster addresses: 3 pod addresses, 6 Services and the tailnet gateway.

## A second node

Open UDP port 8472 between the nodes first. See [Adding a worker node](../../../resources/k8s/README.md#adding-a-worker-node).

## Not covered

- The router's own routes and firewall rules.
- Node ports stay open to the home network, including the metrics store.
- The NAS answers at its own address on the home network; the guard only closes the way through the node.
