# Control4 Linux runners

The CI cluster runs the five Linux build and test jobs for `control4-drivers`. The scale set is `control4-drivers-linux`. It has no idle runners and allows five one-job pods. Each runner has a 2 CPU and 4 GiB limit. The namespace quota covers five pods. The controller and listener run separately from that quota.

The CI VM is planned for the new 128 GB, 16-core Proxmox node: 12 vCPUs at half CPU weight, 24 GiB of memory and a 100 GiB disk. Five runner limits total 20 GiB, leaving about 4 GiB for k3s, Flux and the controllers. The node's usable memory and real job peaks still need measurement. The image build and the Linux helper stay on GitHub-hosted machines. Runner pods use no Docker daemon, Docker socket or privileged container.

## Deployment and secrets

Flux on the CI VM reads `clusters/ci` from the public `default-oci` artifact. It installs sealed-secrets and ARC 0.15.1. The cluster generates its own sealing key. After the cluster starts, run `yarn nx run resource-sealed-secrets:provision --env=ci` to save its public certificate as `resources/sealed-secrets/keys/ci.pub`; do not copy the production private key.

Once the CI key exists, use `OP_VAULT=home-ops yarn nx g @ha/secrets:seal ci --secret=arc-github-app`. Commit the resulting seal and the updated `infrastructure/ci/arc/kustomization.yaml`. The production generator excludes the App; the CI generator selects only the App. The listener cannot sign in until the App seal exists and is unsealed. Do not switch `C4_RUNNER_LINUX` until the network probe passes.

## Network boundary

Each pod's `egress` init container loads `runner-egress.nft` before the runner starts. It refuses private, shared, link-local, reserved and IPv6 destinations other than what the pod needs to resolve names. The runner drops `NET_ADMIN` and `NET_RAW`, so a job cannot change the rules or send raw frames. The CI router zone separately blocks home zones, the router and forwarded ports.

Cutover requires the [CI isolation check](isolation-job/README.md). It runs from a phone as the reviewed job `ci:network-isolation`, once both machine keys are installed and the run is approved. It reads the router's CI block rules back, then tries one TCP port on each address of a short fixed list, which [`targets.py`](targets.py) builds, from a runner pod and from the CI machine. It uses the production node as the control over SSH and creates no production control pod. A rule that does not read back, a port that answers the CI side, a missing control, a changed list or a failed public connection is unproven. A pass claims nothing about other ports or devices, forwarded ports or ports opened by UPnP.

The runner-pod check does not identify which layer refused a connection. The CI-host check runs outside a pod and checks the router path.

### Manual reference

The commands below explain the verifier. They are not a rollout step, and nothing they add to an inventory is a condition of cutover.

Write the inventory from the current network configuration. It has `home_ranges`, `router_addresses`, `forwards`, `targets` and `public`. Each forward has an `address`, `protocol` (`tcp` or `udp`) and `port`. Each target has a `kind` (`home`, `router` or `forward`), an IP `address` and a TCP `port`. Supply at least one reachable home target inside each home range, a reachable router target for each router address and a forward target for every declared address and TCP port. Use an empty `forwards` list when there are none, as the rollout's lists do. `public` has a public IP `address` and TCP `port` reachable from the CI host. `probe.py` cannot check a UDP forward, so it reports an inventory that declares one as unproven. Do not put the inventory in the repository or print it. The results identify targets by number and contain a fingerprint, not their addresses.

On an allowed control computer, run `python3 probe.py control-before --inventory targets.json --out before.json`. Keep the inventory private. Run `python3 probe.py pod --inventory targets.json --out -` in a pod built from the deployed runner template, with the same `egress` init container and security contexts. Capture the `PROBE_RESULT=` line, without the prefix, as `pod.json`. The pod checks GitHub over TCP and reports only whether each target was refused from the runner pod.

From the management Mac, use the existing home-ops SSH path to start `python3 probe.py host --inventory targets.json --before before.json --out -` on the CI machine itself, outside a pod. Transfer the private inventory and control result without printing them, and capture the `PROBE_RESULT=` line as `host.json`. Exit 2 means the host observations are provisional: it is not a pass. Exit 1 means an observation or input failed. The host must reach the inventory's public address; closed or unreachable controls cannot pass.

On the same allowed control computer, run `python3 probe.py control-after --inventory targets.json --before before.json --host-result host.json --out after.json`, then `python3 probe.py verify --inventory targets.json --before before.json --host-result host.json --after after.json --pod-result pod.json`. The final command passes only when both controls reached every target, the CI host was blocked from each target and reached the public address, and the pod refused every target and reached GitHub. It binds all observations to the same inventory and control session. The two controls must complete within 15 minutes on the same control computer. Run the pod check before the first control if it needs more time. Keep the evidence for the cutover and remove the temporary inventory and copies afterward.

The CI host must not have an outbound firewall that blocks these targets: that would make a host refusal unable to demonstrate the router. Pod isolation comes from the init container's nftables rules. Run the live checks: a successful disposable test is not a substitute for them.

The [Windows CI VM](../../../resources/windows-ci/README.md#network) is checked from inside Windows by
`resource-windows-ci:probe`, which runs from firstmate as a job and reads the router's CI block rules back first.
[`targets.py`](targets.py) builds its list too, with three more targets than the Linux one. Its controls differ:
they come from the computer running it, and from `k8s-main` for the storage target alone, with `--storage-only`
there, `--storage-control` and, at `verify`, both records on the computer running it, `PROBE_STORAGE` naming the
target on both and `PROBE_RUN` the run.

## Monitoring and activation

The listener serves Prometheus metrics on port 8080 through a TCP NodePort at 30080. The CI VM's node exporter listens on TCP 9100. The router must allow these ports from k8s-main only.

After the monitoring change merges, Flux enables the `ci-monitoring` component from `deployments/production/metrics/kustomization.yaml`. Verify both scrapes and alert rules in production before cutover.

The component adds both vmagent scrapes and the `CIVMDown` and `CIRunnerListenerDown` alerts. Each alerts after five minutes without a scrape. `TargetDown` excludes these jobs to avoid duplicate incidents. GitHub keeps job logs.

Only after the router denial has independent evidence and monitoring activation passes, set `C4_RUNNER_LINUX` to `control4-drivers-linux`, then check one pull request run and one main run. Delete the variable to return subsequent jobs to GitHub-hosted runners.
