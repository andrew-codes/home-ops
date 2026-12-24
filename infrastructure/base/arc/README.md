# Control4 Linux runners

The CI cluster runs the five Linux build and test jobs for `control4-drivers`. The scale set is `control4-drivers-linux`. It has no idle runners and allows five one-job pods. Each runner has a 2 CPU and 4 GiB limit. The namespace quota covers five pods. The controller and listener run separately from that quota.

The CI VM is planned for the new 128 GB, 16-core Proxmox node: 12 vCPUs at half CPU weight, 24 GiB of memory and a 100 GiB disk. Five runner limits total 20 GiB, leaving about 4 GiB for k3s, Flux and the controllers. The node's usable memory and real job peaks still need measurement. The image build and the Linux helper stay on GitHub-hosted machines. Runner pods use no Docker daemon, Docker socket or privileged container.

## Deployment and secrets

Flux on the CI VM reads `clusters/ci` from the public `default-oci` artifact. It installs sealed-secrets and ARC 0.15.1. The cluster generates its own sealing key. After the cluster starts, save its public certificate as `resources/sealed-secrets/keys/ci.pub`; do not copy the production private key.

Once the CI key exists, use `OP_VAULT=home-ops yarn nx g @ha/secrets:seal ci --secret=arc-github-app`. Commit the resulting seal and the updated `infrastructure/ci/arc/kustomization.yaml`. The production generator excludes the App; the CI generator selects only the App. The listener cannot sign in until the App seal exists and is unsealed. Do not switch `C4_RUNNER_LINUX` until the network probe passes.

## Network boundary

Each pod's `egress` init container loads `runner-egress.nft` before the runner starts. It refuses private, shared, link-local, reserved and IPv6 destinations, except for loopback and the pod's configured IPv4 DNS servers on port 53. The runner drops `NET_ADMIN` and `NET_RAW`, so a job cannot change the rules or send raw frames. The CI router zone separately blocks home zones, the router and forwarded ports. The pod rules alone cannot identify the router's public addresses.

The current `probe.py` always exits nonzero and cannot authorize cutover. A closed port also returns a refusal, and the pod's own rules can stop traffic before it reaches the router. The router denial needs independent evidence before this check can prove the boundary.

For investigation, run `probe.py` in a pod made from the deployed runner template, with the same init container and security context. Pass every home CIDR with `--home`, every current router IP with `--router`, and each forwarded TCP or UDP port with `--forward tcp/PORT` or `--forward udp/PORT`. When there are no forwards, pass `--forward none`. The probe checks GitHub, the first and last address of each home CIDR on TCP 22, 80 and 443, and every router address on those ports and every supplied forward. Leave `--github-url` at its default for the live check; its override is only for isolated tests. It accepts an explicit refusal, not a timeout or an open port. A refused port alone does not identify which rule refused it, and checking range endpoints does not test every host in a range. The router inventory and this live probe remain necessary before jobs run here.

For a probe pod, construct its spec from the deployed `AutoscalingRunnerSet` and replace the runner command with `python3 -c` and the contents of `probe.py`. Keep its `egress` init container, volumes and security contexts. Pass the inventory as separate arguments, inspect its logs and exit status, and delete the pod afterward. A successful isolated test is not a substitute for this check on the CI network.

## Monitoring and activation

The listener serves Prometheus metrics on port 8080 through a TCP NodePort at 30080. The CI VM's node exporter listens on TCP 9100. The router must allow these ports from k8s-main only.

Monitoring is prepared but not deployed before the CI VM exists. Merge the App seal first. After the VM and listener both answer, add the following one component entry to `deployments/production/metrics/kustomization.yaml` and merge that change:

```yaml
components:
  - ci-monitoring
```

The component adds both vmagent scrapes and the `CIVMDown` and `CIRunnerListenerDown` alerts. Each alerts after five minutes without a scrape. `TargetDown` excludes these jobs to avoid duplicate incidents. An exporter or network failure is indistinguishable from a VM failure to the VM alert. GitHub keeps job logs; the CI cluster ships no logs home.

Only after the router denial has independent evidence and monitoring activation passes, set `C4_RUNNER_LINUX` to `control4-drivers-linux`, then check one pull request run and one main run. Delete the variable to return subsequent jobs to GitHub-hosted runners.
