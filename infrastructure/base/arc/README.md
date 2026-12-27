# Control4 Linux runners

The CI cluster runs the five Linux build and test jobs for `control4-drivers`. The scale set is `control4-drivers-linux`. It has no idle runners and allows five one-job pods. Each runner has a 2 CPU and 4 GiB limit. The namespace quota covers five pods. The controller and listener run separately from that quota.

The CI VM is planned for the new 128 GB, 16-core Proxmox node: 12 vCPUs at half CPU weight, 24 GiB of memory and a 100 GiB disk. Five runner limits total 20 GiB, leaving about 4 GiB for k3s, Flux and the controllers. The node's usable memory and real job peaks still need measurement. The image build and the Linux helper stay on GitHub-hosted machines. Runner pods use no Docker daemon, Docker socket or privileged container.

## Deployment and secrets

Flux on the CI VM reads `clusters/ci` from the public `default-oci` artifact. It installs sealed-secrets and ARC 0.15.1. The cluster generates its own sealing key. After the cluster starts, run `yarn nx run resource-sealed-secrets:provision --env=ci` to save its public certificate as `resources/sealed-secrets/keys/ci.pub`; do not copy the production private key.

Once the CI key exists, use `OP_VAULT=home-ops yarn nx g @ha/secrets:seal ci --secret=arc-github-app`. Commit the resulting seal and the updated `infrastructure/ci/arc/kustomization.yaml`. The production generator excludes the App; the CI generator selects only the App. The listener cannot sign in until the App seal exists and is unsealed. Do not switch `C4_RUNNER_LINUX` until the network probe passes.

## Network boundary

Each pod's `egress` init container loads `runner-egress.nft` before the runner starts. It refuses private, shared, link-local, reserved and IPv6 destinations, except for loopback and the pod's configured IPv4 DNS servers on port 53. The runner drops `NET_ADMIN` and `NET_RAW`, so a job cannot change the rules or send raw frames. The CI router zone separately blocks home zones, the router and forwarded ports. The pod rules alone cannot identify the router's public addresses.

Cutover requires two checks against the same private JSON inventory. The runner-pod check confirms that the pod refuses each inventoried path; it does not identify which layer refused it. The CI-host check runs outside a pod and checks the router path, with a reachable control from an allowed computer before and after the host check. Both checks must pass. A closed target, a missing control, a changed inventory or a failed public connection is unproven. HOO-707 runs the live checks after HOO-709's network is in place.

Build the inventory from the current router and network configuration. The inventory has `home_ranges`, `router_addresses`, `forwards`, `targets` and `public`. Each forward has an `address`, `protocol` (`tcp` or `udp`) and `port`. Each target has a `kind` (`home`, `router` or `forward`), an IP `address` and a TCP `port`. Supply at least one reachable home target inside each home range, a reachable router target for each router address and a forward target for every declared address and TCP port. Use an empty `forwards` list only when there are none. `public` has a public IP `address` and TCP `port` reachable from the CI host. The home targets are samples, not every host in a range. This probe uses TCP only. If a UDP forward is present, it reports the inventory unproven and cannot authorize cutover. Do not put the inventory in the repository or print it. The results identify targets by number and contain a fingerprint, not their addresses.

On an allowed control computer, run `python3 probe.py control-before --inventory targets.json --out before.json`. Keep the inventory private. Run `python3 probe.py pod --inventory targets.json --out -` in a pod built from the deployed runner template, with the same `egress` init container and security contexts. Capture the `PROBE_RESULT=` line, without the prefix, as `pod.json`. The pod checks GitHub over TCP and reports only whether each target was refused from the runner pod.

From the management Mac, use the existing home-ops SSH path to start `python3 probe.py host --inventory targets.json --before before.json --out -` on the CI machine itself, outside a pod. Transfer the private inventory and control result without printing them, and capture the `PROBE_RESULT=` line as `host.json`. Exit 2 means the host observations are provisional: it is not a pass. Exit 1 means an observation or input failed. The host must reach the inventory's public address; closed or unreachable controls cannot pass.

On the same allowed control computer, run `python3 probe.py control-after --inventory targets.json --before before.json --host-result host.json --out after.json`, then `python3 probe.py verify --inventory targets.json --before before.json --host-result host.json --after after.json --pod-result pod.json`. The final command passes only when both controls reached every target, the CI host was blocked from each target and reached the public address, and the pod refused every target and reached GitHub. It binds all observations to the same inventory and control session. The two controls must complete within 15 minutes on the same control computer. Run the pod check before the first control if it needs more time. Keep the evidence for the cutover and remove the temporary inventory and copies afterward.

The CI host must not have an outbound firewall that blocks these targets: that would make a host refusal unable to demonstrate the router. HOO-710's deployment code adds no such firewall, but the live machine still needs a check. Pod isolation comes from the init container's nftables rules, not a Flux NetworkPolicy. A successful disposable test is not a substitute for the live checks.

The phone-approved isolation job is in [`isolation-job`](isolation-job/README.md). It is not available until the reviewed job launcher includes its entry and the required machine keys are installed. It keeps the existing single-inventory verifier and uses the production node as the reachable control over SSH, without creating a pod there.

The [Windows CI VM](../../../resources/windows-ci/README.md#network) is checked with the same
inventory and controls, from inside Windows: `resource-windows-ci:probe` runs them.

## Monitoring and activation

The listener serves Prometheus metrics on port 8080 through a TCP NodePort at 30080. The CI VM's node exporter listens on TCP 9100. The router must allow these ports from k8s-main only.

After the monitoring change merges, Flux enables the `ci-monitoring` component from `deployments/production/metrics/kustomization.yaml`. Verify both scrapes and alert rules in production before cutover; those checks are still pending.

The component adds both vmagent scrapes and the `CIVMDown` and `CIRunnerListenerDown` alerts. Each alerts after five minutes without a scrape. `TargetDown` excludes these jobs to avoid duplicate incidents. An exporter or network failure is indistinguishable from a VM failure to the VM alert. GitHub keeps job logs; the CI cluster ships no logs home.

Only after the router denial has independent evidence and monitoring activation passes, set `C4_RUNNER_LINUX` to `control4-drivers-linux`, then check one pull request run and one main run. Delete the variable to return subsequent jobs to GitHub-hosted runners.
