# GitHub Actions runners (Actions Runner Controller)

The cluster runs the Linux lint, types and test jobs of `andrew-codes/control4-drivers` so they stop drawing on the account's included GitHub-hosted minutes. GitHub's billing documentation says self-hosted runners are free and do not reduce included usage.

- **Controller** (`arc-systems` namespace): the `gha-runner-scale-set-controller` chart. It watches only the `arc-runners` namespace (`flags.watchSingleNamespace`), with Roles there and in its own namespace rather than a ClusterRole, and creates one pod per queued job. A scale set in another namespace needs that flag changed.
- **Scale set** `control4-drivers-linux` (`arc-runners` namespace): the `gha-runner-scale-set` chart, registered for that one repository. `minRunners: 0` keeps no pod while idle, and `maxRunners: 2` (see Capacity). A CI run has five Linux jobs: the build, two license service shards and two driver shards.
- Each pod is new for one job and is deleted when the job ends (ephemeral runner). It runs the `ghcr.io/actions/actions-runner` image and installs `build-essential` and `libssl-dev` on start, because the driver tests compile Lua. The image carries the Docker client, but the pod runs no Docker daemon and mounts no Docker socket, so nothing in it is privileged. A job reaches only the cluster DNS and public addresses other than the home's own (see [Network](#network)). The service image build needs a daemon, so it stays on GitHub-hosted runners. At the recent pace it uses about 230 minutes a month, well inside the included minutes.

The image build, the `Lint, types and tests` check that reads the other jobs' results, the three helper jobs and release stay on GitHub-hosted runners. The Linux helper's service-manager test needs systemd, a logind session and passwordless sudo, and release holds the signing key.

Flux applies this through the `arc` Kustomization in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml), from [`infrastructure/production/arc`](../../production/arc/kustomization.yaml). That directory also holds the sealed Secret `arc-github-app`, which the scale set's listener signs in to GitHub with.

## Capacity

One node of 16 CPUs and about 17.8 GiB runs everything. Over the seven days before this was written, the other workloads used up to 11.3 GiB, which left about 6.4 GiB free at the busiest point. The runners are capped to fit that:

| Per pod | Requests             | Limits                  |
| ------- | -------------------- | ----------------------- |
| runner  | 500m, 1Gi, 1Gi disk  | 2 CPU, 2.25Gi, 5Gi disk |
| Two     | 1 CPU, 2Gi, 2Gi disk | 4 CPU, 4.5Gi, 10Gi disk |

- `maxRunners: 2`, so of the five Linux jobs in a CI run three wait for a free pod. By the estimate below a job needs about 1.54 GiB, so add pods rather than make them smaller: raise `maxRunners`, and the quota with it, when the node has more memory.
- `ResourceQuota` `runners` enforces the two-pod totals above whatever `maxRunners` says, including disk: a pod's checkout, caches and package installs count against its disk limit and are evicted past it.
- The `ci-runners` PriorityClass (value -100, never preempts) puts every runner pod below all other workloads, and a runner pod never evicts another pod to start. Under memory pressure the kubelet first picks pods that use more than they requested, and among those the lowest priority goes first. A runner pod over its 1Gi request therefore goes before any other workload that is also over its request. A workload over its request can still go before a runner pod that stays under its own.
- A pod that passes its own memory limit is killed and its job fails. A pod that passes its disk limit is evicted.
- The runner container sets `YARN_TASK_POOL_MODE=async`. In the runner image with 2 CPUs, `yarn install` in `control4-drivers` used about 2 GiB with Yarn's default worker threads. In async mode Yarn unpacks packages in its main thread, and the install finished in 1.5 GiB but not in 1.375 GiB. The runner's own Listener program used 0.165 GiB as it started. The two were measured apart, so their sum, 1.54 GiB, is a sizing estimate for one job, not a measured minimum.
- If a job is killed for memory, raise that pod's limit and the quota together, and check the free memory again with `gcx` first.

## One-time setup

1. **GitHub App:** the App `home-ops-self-hosted-runners` is owned by `andrew-codes`, with Repository permissions Actions (read), Administration (read and write) and Metadata (read), and no webhook. It is installed on `andrew-codes/control4-drivers`, `andrew-codes/home-ops` and `andrew-codes/backroom`, so later scale sets for the other two can use it. Whoever holds its key can administer runners on all three. The scale set here registers for `control4-drivers` only. To replace its key, see [Replacing the App key](#replacing-the-app-key).
2. **1Password:** the item `arc-github-app` in the `home-ops` vault holds the fields `github_app_id`, `github_app_installation_id` and `github_app_private_key`. Paste the whole key file into the key field. A one-line text field turns its line breaks into spaces, and the generator puts them back. Delete the downloaded key file afterwards.
3. **Seal and commit:**

   ```sh
   OP_VAULT=home-ops yarn nx g @ha/secrets:seal production --secret=arc-github-app
   ```

   This reads only the three fields of `arc-github-app` and writes `infrastructure/production/arc/arc-github-app-sealed.yaml`. No other sealed file changes. The Secret lands in `arc-runners`, which the `arc` Kustomization creates, so the generator writes it next to that Kustomization rather than in the shared `secrets` directory, and adds it to that directory's `kustomization.yaml` when it is not listed there yet. If a field cannot be read or is blank, the installation ID is not a whole number above 0, or the key cannot be read as an RSA private key, the generator stops, names the field and changes no file. Before it seals the key, it prints the key's `SHA256:` fingerprint. In the App's settings, under Credentials, Key pairs, check that GitHub lists that fingerprint. Every listed key can sign in as the App, so delete any other key you no longer use.

   Stage the sealed file, and `kustomization.yaml` in case the generator added the entry. `git add` stages nothing for a file that did not change, and other work in the working copy stays as it is:

   ```sh
   git add infrastructure/production/arc/arc-github-app-sealed.yaml infrastructure/production/arc/kustomization.yaml
   git status --short infrastructure/production/arc
   ```

   `git status` then shows the sealed file staged, and `kustomization.yaml` only when the entry was new.

4. **Merge and let Flux apply.** `kubectl get autoscalingrunnersets -n arc-runners` shows `control4-drivers-linux`.
5. **Check the listener.** A listener pod that runs has not yet proved that GitHub accepted the App. The listener is healthy when its log shows `Handling initial session statistics` and then `Getting next message` again about once a minute, with no restarts:

   ```sh
   kubectl get pods -n arc-systems -l app.kubernetes.io/component=runner-scale-set-listener
   kubectl logs -n arc-systems -l app.kubernetes.io/component=runner-scale-set-listener --tail=20
   ```

   The listener logs the first line only after GitHub opened a message session for it, which needs the App's key. If the log shows an error and the pod restarts, read the error and fix the App or the sealed key first.

6. **Check the runner network.** The jobs may run here only with the egress rules in force (see [Network](#network)). In a checkout of the merged `main`, check that the deployed scale set starts each pod with the `egress` container, that its runner container drops `NET_ADMIN` and `NET_RAW`, and that the ConfigMap holds exactly this directory's rules and the script that loads them. The first command must print `egress`, the second `["NET_ADMIN","NET_RAW"]`, and the third and fourth nothing:

   ```sh
   kubectl get autoscalingrunnerset control4-drivers-linux -n arc-runners -o jsonpath='{.spec.template.spec.initContainers[*].name}{"\n"}'
   kubectl get autoscalingrunnerset control4-drivers-linux -n arc-runners -o jsonpath='{.spec.template.spec.containers[?(@.name=="runner")].securityContext.capabilities.drop}{"\n"}'
   kubectl get configmap runner-egress -n arc-runners -o jsonpath='{.data.runner-egress\.nft}' | diff - infrastructure/base/arc/runner-egress.nft
   kubectl get configmap runner-egress -n arc-runners -o jsonpath='{.data.runner-egress\.sh}' | diff - infrastructure/base/arc/runner-egress.sh
   ```

   `resources/k8s/src/__tests__/arc-runner-egress.test.ts` checks the rules and the script on every change, in a throwaway network namespace. It cannot show what a pod in the cluster reaches, so step 8 also needs the network checks below.

7. **Before the switch:** check that fork pull requests still cannot run workflows (see Trust) and that the image build stays hosted. The first command must print `false`, and the second must list no `C4_RUNNER_IMAGE`:

   ```sh
   gh api repos/andrew-codes/control4-drivers/actions/permissions/fork-pr-workflows-private-repos --jq .run_workflows_from_fork_pull_requests
   gh variable list -R andrew-codes/control4-drivers
   ```

8. **Repository variable, last:** set the Actions variable `C4_RUNNER_LINUX` in `control4-drivers` to `control4-drivers-linux` only when all of these hold:

   - The listener is healthy (step 5).
   - Step 6 printed exactly what it must, so the deployed rules and script are this directory's files.
   - The pull request that last changed `runner-egress.nft` or `runner-egress.sh` records two passing network checks of those files. Each runs from a pod that loads them, in a throwaway cluster on a computer whose traffic leaves through the home's internet connection. The isolation check finds every home, cluster and tailnet address refused. The download check finds every download the jobs need getting through: the hosts under [Network](#network), the apt mirrors, Git, Node.js with Corepack and Yarn, Go and a module from its proxy, and the Lua setup.
   - The router rejects the deployed runners at every one of its internet addresses. The pods' own rules leave those addresses to the router's cluster node policy (see [Router policy](#router-policy)), and the throwaway cluster's traffic does not leave from the node, so only a pod on the node shows it. A pod made from the deployed scale set's own pod template, with [`boundary-probe.sh`](boundary-probe.sh) in place of the runner, checks where the jobs will run. Follow the policy's [run order](#run-order): it runs this probe once with `before`, while the policy is switched off, and again with `after`, once it is on. Both runs take `PROBE_NODE`, the node's address, and `PROBE_TARGETS`, every address of the router's internet connections that are up, which the owner loads once in their own terminal and the probe never prints:

     ```sh
     probe() { # before | after
       local pass pod log state
       case $1 in before) pass="baseline valid" ;; after) pass="boundary held" ;; *) return 2 ;; esac
       pod=$(kubectl get autoscalingrunnerset control4-drivers-linux -n arc-runners -o json \
         | jq --rawfile probe infrastructure/base/arc/boundary-probe.sh --arg phase "$1" --arg node "$PROBE_NODE" --arg targets "$PROBE_TARGETS" '{apiVersion: "v1", kind: "Pod", metadata: {generateName: "egress-probe-", namespace: "arc-runners"}, spec: (.spec.template.spec | .restartPolicy = "Never" | .containers |= map(select(.name == "runner") | .command = ["bash", "-c", $probe, "boundary-probe", $phase] | del(.args) | .env = (.env // []) + [{name: "PROBE_NODE", value: $node}, {name: "PROBE_TARGETS", value: $targets}, {name: "HOST_IP", valueFrom: {fieldRef: {fieldPath: "status.hostIP"}}}]))}' \
         | kubectl create -f - -o name) || { echo "probe $1: no pod was created"; return 1; }
       echo "probe $1: $pod"
       kubectl wait "$pod" -n arc-runners --for=jsonpath='{.status.phase}'=Succeeded --timeout=5m
       kubectl logs "$pod" -n arc-runners -c egress
       log=$(kubectl logs "$pod" -n arc-runners -c runner)
       printf '%s\n' "$log"
       state=$(kubectl get "$pod" -n arc-runners -o jsonpath='{.status.phase}')
       if ! kubectl delete "$pod" -n arc-runners; then
         echo "probe $1 did not pass: $pod is still there, so delete it before going on"
         return 1
       fi
       if [ "$state" = Succeeded ] && [ "$(printf '%s\n' "$log" | tail -n 1)" = "$pass" ]; then
         echo "probe $1 passed"
       else
         echo "probe $1 did not pass"
         return 1
       fi
     }
     probe before   # then, once the policy is switched on: probe after
     ```

     The `egress` log must show `egress rules loaded` both times. The probe first checks that the pod runs on the node the policy names (`HOST_IP` against `PROBE_NODE`) and that a visitor's page sees its traffic come from one of the targets; when either does not hold, it stops before any connection. It then makes one request to each host the jobs download from, the hosts of the download check above: GitHub and its Actions service, artifact and log hosts, the npm and Yarn registries, nodejs.org, the Go proxy and checksum database, lua.org, Ubuntu's mirrors and the git PPA. Any HTTP answer counts there, since the Actions hosts answer a bare request with an error status, so those `reach` lines are smoke checks only. Then it downloads the public packages and artifacts the jobs' steps download, one from each host that serves them without signing in: actions/checkout over Git's HTTPS protocol and as a tarball through api.github.com, setup-node's and setup-go's manifests and a Node.js and a Go release from them, nodejs.org's index, Corepack, Yarn and a Yarn package, a Go module and its checksum, Lua's source, and the Ubuntu and git PPA release files. Each download must end on status 200 after any redirect and come through whole and not empty, and its body must be what the probe's list says it is. The releases that never change, the Node.js and Go releases, Corepack, the Yarn package, the Go module and Lua's source, must match the SHA-256 the probe pins for each, checked against its publisher's own. Every other download must start with its marker, the first bytes its payload started with when the probe's list was written: Git's service line, gzip's header, a JSON array's opening bracket and line break, Yarn's `#!` line, the checksum record's number and module line, or a signed release file's PGP header. So a page that answers 200 in a package's place does not pass. A marker is a sample, so it tells a payload from another page but proves neither its format nor that it is the file the jobs use. Any other download prints `fetch <url> failed: <why>`. The Actions service's own hosts answer only a job's token, so step 9's first CI run shows those. It prints the time it starts connecting, opens one connection to 443 and 22 of each target and to the Kubernetes API's Service address without sending anything, prints `open`, `refused` or `failed` for each, never an address, and prints the time it finished. The policy's log is read between those two times. Only the kernel's "Connection refused" counts as `refused`: the rules' reset gives it, and so does a reset or a port-unreachable answer from the router. A timeout, an unreachable address or any other error prints `failed`. The last line is the verdict:

     | Run      | Passes, exit 0                                                                                                           | Fails, exit 1                                                                                                                                                                                                           |
     | -------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
     | `before` | `baseline valid`: every target's 443 opens, its 22 opens or is refused, every host answers, every download comes through | `baseline not valid: <why>`. A refusal now could not be told from the policy's later, so do not switch it on until the baseline is valid                                                                                |
     | `after`  | `boundary held`: every target's 443 and 22 refused, every host answers, every download comes through                     | `boundary not held: <why>` when a target or the API opens, or `inconclusive: <why>` when something timed out, failed, or the pod or its traffic was not what the run was pinned to. Either way, the jobs stay on GitHub |

     The two runs together, with the policy's log showing the second run's rejected connections, show that the policy is what refuses the pods. Each run makes a new pod under a name of its own, prints that name, and reads, judges and deletes only that pod. If the pod cannot be made, the run stops there. It prints `probe <phase> passed` only when that pod ended `Succeeded`, its last line is the phase's passing verdict and the pod was deleted. Otherwise it prints `probe <phase> did not pass` and returns 1. When the delete fails, that line names the pod, which still holds part of the namespace's quota: delete it with `kubectl delete <name> -n arc-runners` and check that `kubectl get pods -n arc-runners` no longer lists it before going on. A pod that ends `Failed` makes `kubectl wait` run out its five minutes first. It needs write access to `arc-runners`, so the cluster's owner runs it in their own terminal, from a checkout of `main` at the commit that merged the change. Then check that UnPoller and Home Assistant's UniFi integration, on the same node, still read the router afresh at its home address, as the run order says.

   - Public names give the home's address nothing extra. In the Cloudflare dashboard, for `remodel.smith-simms.family` and `drivers.andrew.codes`, no WAF custom rule, IP access rule, rate limiting rule or Access policy lets the home's public address in, or past a limit, where another visitor is refused or limited. The repository cannot show those rules, so they are read in the dashboard, in a browser signed in to the account. Only the sign-in is the account owner's; the reading itself is not.
   - Step 7 holds.

   Some of these checks read what is deployed, so they can only run after the change that needs them has merged. Merging that change with a check still to run puts the check off. It does not clear the switch: leave the variable unset until every check above has run and passed. A check that cannot run keeps the jobs on GitHub, and nothing stands in for its pass. Step 9's check of the first CI run comes after the switch and does not stand in for any of these checks.

   The five Linux jobs then run here. `image.yml` reads its own variable, `C4_RUNNER_IMAGE`, so the image build stays hosted. Otherwise leave the variable unset: a job queued for a runner that does not exist waits and is cancelled after 24 hours. Delete the variable to go back to GitHub-hosted runners (`docs/ci-runners.md` in that repository).

9. **Check the next run on main.** `ci.yml` and `image.yml` start only on a pull request or a push to `main`, and neither has `workflow_dispatch`. In the CI run of the next push to `main`, the five Linux jobs run on `control4-drivers-linux` runners and pass, and each runner pod's `egress` container logged `egress rules loaded`. This run is the first to show the Actions service's own traffic from the runners, which needs a job's token: the job's messages, logs and results. A runner pod is deleted when its job ends, so read that line in VictoriaLogs with `gcx` (`kubernetes.pod_namespace:="arc-runners" "egress rules loaded"`). If a job fails because a download is refused, delete the variable first, then see [Network](#network). A push to `main` also runs `image.yml`, which pushes the `latest` and commit tags of `ghcr.io/andrew-codes/control4-license-service`, so a commit made only to start a run publishes an image too.

## Replacing the App key

The controller does not watch Secrets. A resealed key reaches the listener only when the controller restarts or recreates the listener for another reason.

1. In the App's settings, open Credentials, then Key pairs, and press New key. Keep the old key for now.
2. Put the new key in the 1Password item, then seal and commit as in steps 2 and 3. Check the printed fingerprint against the new key in GitHub's list.
3. Merge and let Flux apply it.
4. Wait until the sealed-secrets controller has unsealed the new key. Once Flux has applied the commit, this prints the SealedSecret's generation and the generation the controller last processed, which must match, and then `True`:

   ```sh
   kubectl get sealedsecret arc-github-app -n arc-runners \
     -o jsonpath='{.metadata.generation} {.status.observedGeneration} {.status.conditions[?(@.type=="Synced")].status}{"\n"}'
   ```

5. Restart the controller. When it starts, it reads the Secret again and recreates the listener pod with the new key:

   ```sh
   kubectl rollout restart deployment/arc-controller -n arc-systems
   ```

6. Check the listener as in step 5 of the one-time setup: a new pod whose log shows `Handling initial session statistics` after the restart.
7. Then delete the old key in the App's settings.

## Network

Each runner pod's first init container, `egress`, loads [`runner-egress.nft`](runner-egress.nft) into the pod's own network namespace with [`runner-egress.sh`](runner-egress.sh) and exits. The runner starts only after it succeeds. The rules refuse every connection to a private (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), shared (100.64.0.0/10, the tailnet), link-local (169.254.0.0/16), multicast or reserved IPv4 address, and to every IPv6 address. That covers the home network's devices and services, the router at its home address, the node and its kubelet, node ports, other pods and Services, the Kubernetes API included. The router's internet addresses are the router's to reject (below). Two things stay open besides the public internet: the pod's nameservers (the cluster DNS Service) on port 53, and the pod itself through `lo`. A refused TCP connection fails at once with "Connection refused", and other refused traffic gets an ICMP "administratively prohibited" error.

Public addresses stay open because the jobs download from GitHub, the npm and Yarn registries, Ubuntu's mirrors and the git PPA, nodejs.org, the Go proxy and lua.org, and those addresses change. Flannel, the cluster's network plugin, enforces no NetworkPolicy and cannot filter by host name, so a Kubernetes NetworkPolicy here would be accepted and do nothing.

The home's own public address is public, but from inside the home it reaches the router's own console and SSH, which no outside client reaches. The router holds it on an internet port, and it changes. Nothing in the cluster reads it: the router itself rejects the node at every address of its own but its home one, with the cluster node policy (see [Router policy](#router-policy)). A pod's traffic leaves the node under the node's address, and the scale set runs every runner pod on that node, so the policy covers every runner pod. The router's home address stays open to the node, for UnPoller, Home Assistant's UniFi integration and the node's own route out, and the pods' own rules refuse it as a private address. The router hands a forwarded port's traffic from inside on to its target past that policy, so the run order stops while the router forwards any port, translates any destination, hands packets to a program or has UPnP on. This takes the router to hold the home's public address on its own internet port, with no other router in front of it; the deployed check in step 8 shows whether it does.

What is left of the home on public addresses is what any outside client gets: the two names the Cloudflare tunnel serves, `remodel.smith-simms.family` and `drivers.andrew.codes` (see [Access model](../../../README.md#access-model)). They stay public on purpose. A job reaches them through Cloudflare's edge as any visitor does, and Cloudflare hands the home's public address to them as the visitor's, the address every device at home shows them too. The remodel site's vote collector uses it only for its rate limits, and the license service counts wrong codes per address, so a job could use up the home's share of either. As far as this repository and the license service's README show, neither lets an address in where another visitor is refused, and the license service's owner page answers only on the tailnet. Cloudflare's own rules for these names are made in its dashboard, not here; the documented ones, the license service's HTTPS redirects, do not look at the visitor's address. A job can also look up home names through the cluster DNS, but every address they resolve to is refused.

The runner container drops `NET_ADMIN` and `NET_RAW`. Root in it, which the image's passwordless sudo gives every job, can therefore neither change the rules nor open a raw socket to send frames past them. The `egress` container fails the pod when the rules do not load, when the pod's `resolv.conf` names no IPv4 nameserver, or when the API's Service address still answers after the load, so no runner starts without the rules.

[`resources/k8s/src/__tests__/arc-runner-egress.test.ts`](../../../resources/k8s/src/__tests__/arc-runner-egress.test.ts) loads the rules in a throwaway network namespace and tries the first and last address of each refused range and the addresses just outside each one. It runs `boundary-probe.sh` there too, against a stand-in router that answers at its internet addresses or, standing in for the cluster node policy, rejects them with a reset. That checks that the probe prints `baseline valid` before the policy and `boundary held` after it, that a port refused before the policy is no baseline, that a timeout or a host that does not answer leaves the run inconclusive, that in either run a download that is denied, redirected nowhere, cut short, empty, not its pinned payload, not starting with its marker or with no check of its payload keeps the verdict from passing, and that a pod off the pinned node, traffic from an address that is not a target, or a visitor's page whose transfer fails part way stops it before any connection. It also runs both containers under Docker in one shared network namespace to check what each may change. Each pod is new for one job and the ConfigMap keeps its name, so a change to the rules reaches the next job without a restart.

## Router policy

The cluster node policy is one firewall policy on the router that keeps the node, and so every runner pod on it, off every address of the router but its home one. The cluster's owner makes it and takes it out in the UniFi console. Nothing in this repository writes to the router or reads it.

A runner pod's traffic leaves the node under the node's address. From inside the home, the addresses of the router's internet connections are the router itself, in its Gateway zone, so a connection to one reaches the router's own console and SSH as it would from the LAN, not as an outside visitor's would. The pods' own rules refuse every home and private address, the router's home address among them, but not the internet addresses, which change and which nothing in the cluster reads. This policy covers those without naming them.

In the UniFi console, under Settings, Policy Engine, the policy reads:

| Setting           | Value                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Name              | `Cluster node - reject at the gateway's other addresses`                                                     |
| Source            | Zone Internal, IP: the node's address, the `ip` field of the 1Password item `k8s`                            |
| Destination       | Zone Gateway, IP: the router's home address, the `ip` field of the 1Password item `unifi`, Match Opposite on |
| Port and protocol | Any port, all protocols                                                                                      |
| Action            | Reject                                                                                                       |
| IP Version        | IPv4                                                                                                         |
| Syslog logging    | On                                                                                                           |

Match Opposite makes the policy cover every address of the Gateway zone but the home one. Without it, the policy would reject the node at the router's home address, which UnPoller and Home Assistant's UniFi integration read the router at and which the node routes through. So the policy is saved switched off, and switched on only after its settings read back as above.

It is a rejection, not a drop, so the boundary probe in step 8 of the one-time setup reads `refused`, and a broken path still reads `failed`. Downloads go to the External zone, which the policy does not touch. Anything on the node that uses another of the router's addresses, such as its address on another network, is refused too, and the policy logs each match. It names one node, and the runner pods run on that node only (the scale set's `nodeSelector`): a second node needs its address in the policy and the selector widened, with the jobs on GitHub meanwhile.

### Run order

The policy counts as the boundary only once all of these steps have passed, in this order, with `C4_RUNNER_LINUX` unset in control4-drivers throughout. They are cutover checks: they run after the change merges and before the variable is set. If the console cannot do a step as it is written here, stop: the jobs stay on GitHub.

1. **Internet addresses.** In the UniFi console, Settings, Internet lists the router's internet connections. Each one must read as up, with an IPv4 address, or as down. A connection in any other state, or up with no IPv4 address, stops here: unknown is not down. The node's entry under Client Devices must keep the node's address as its fixed IP. In the terminal that will run the probe, load the node's address and the addresses of the connections that are up, and keep that terminal for both probe runs. The probe never prints them:

   ```sh
   PROBE_NODE="$(op read 'op://<vault>/k8s/ip')"
   printf 'Internet addresses, separated by spaces: '; read -r PROBE_TARGETS
   ```

2. **Forwarding and translation.** In the console, Settings, Internet shows UPnP off, and the Policy Table lists no enabled port forward and no enabled NAT rule that hands a connection to another destination. Source NAT, masquerading, exclusions and disabled rules pass. The router hands a forwarded port of an internet address on to its target from inside the home too, past the Gateway zone, so the policy is the boundary only while there is none. Then, over SSH on the UDM from a computer that already knows its host key, read every rule the router's kernel applies to packets, since the console may not show one that a feature of the router adds itself, such as a redirect or a hand-off to a program. In the UDM's shell, run:

   ```bash
   iptables -V
   backend=$(iptables -V | sed -n 's/.*(\(.*\))$/\1/p')
   if saved=$(iptables-save 2>&1) && grep -qx '\*nat' <<<"$saved" && awk '
       /^\*/ { if (open) bad = 1; open = 1 }
       /^COMMIT$/ { if (!open) bad = 1; open = 0 }
       /^#/ && !/^# (Generated by|Completed on) / { bad = 1 }
       tolower($0) ~ /warning/ { bad = 1 }
       END { exit bad || open }
     ' <<<"$saved"; then
     grep '^\*' <<<"$saved" | xargs echo "iptables read:"
     awk '
       /^\*/ { table = substr($1, 2) }
       /^:/ { chain[table, substr($1, 2)] = 1 }
       /^-A / {
         t = ""
         for (i = 3; i < NF; i++) if ($i == "-j" || $i == "-g") t = $(i + 1)
         if (t == "" || (table, t) in chain || t ~ /^(ACCEPT|DROP|REJECT|RETURN|LOG|NFLOG|MARK|CONNMARK|SNAT|MASQUERADE|TCPMSS)$/) passed++
         else { print "holds the run: " table " " t; held++ }
       }
       END { print "rules that change no destination:", passed + 0; print "rules that hold the run:", held + 0 }
     ' <<<"$saved"
   else
     echo "iptables NOT read"
     saved=
   fi
   if command -v nft >/dev/null; then
     if ruleset=$(nft list ruleset 2>&1); then
       echo "nft ruleset read"
       grep '^table ' <<<"$ruleset" | while read -r _ family name _; do
         if [ "$family" = ip6 ]; then
           echo "table ip6 $name: IPv6 only"
         elif [ "$family" = ip ] && [ "$backend" = nf_tables ] && grep -qx "\*$name" <<<"$saved"; then
           echo "table ip $name: read whole by iptables"
         else
           echo "table $family $name: NOT read"
         fi
       done
     else
       echo "nft ruleset NOT read"
     fi
   elif grep -q '^nf_tables ' /proc/modules; then
     echo "nftables loaded, no nft: NOT read"
   elif config=$(gzip -dc /proc/config.gz 2>/dev/null); then
     if grep -qx 'CONFIG_NF_TABLES=y' <<<"$config"; then echo "nftables built in, no nft: NOT read"; else echo "no nftables in the kernel"; fi
   else
     echo "nftables unknown: NOT read"
   fi
   ```

   Each read must pass before an empty list means anything. `iptables -V` names the backend iptables uses, `legacy` or `nf_tables`. The first read takes every table iptables shows and prints `iptables read` and their names only when each table came back whole, closed by its `COMMIT`, with a nat table among them and no comment line but the header and footer iptables-save writes. Any other comment or a warning stops it, such as `iptables-nft`'s note that a table holds a chain or rule it cannot show, or a note that another backend holds tables of its own. It then sorts every rule of every table by its target. A jump to one of the table's own chains, no target, `ACCEPT`, `DROP`, `REJECT`, `RETURN`, `LOG`, `NFLOG`, `MARK`, `CONNMARK`, `SNAT`, `MASQUERADE` or `TCPMSS` changes no destination and hands the packet to nothing. The policy engine's own accept and reject rules are among these, and step 3's Zones check covers their order. Any other target prints `holds the run` with its table. That includes every translation, such as `DNAT` or `REDIRECT`, even one to the router itself: the kernel translates before the policy's reject runs, so the new destination, such as the home address the policy leaves open, is not one it rejects. It also includes `NFQUEUE` and `QUEUE`, which hand the packet to a program, `TPROXY`, which hands it to one of the router's own sockets, and any target this list does not name. The second read covers nftables, whose own tables iptables does not show. It prints `nft ruleset read` and a line for each table, `no nftables in the kernel` when the running kernel can hold no nftables rule, or a `NOT read` line when nftables may hold rules it cannot read, such as on a router without `nft`. An `ip6` table carries only IPv6, which the pods' own rules refuse. With the `nf_tables` backend, an `ip` table is iptables' own only when the first read showed it whole under the same name, so it holds no rule but those that read listed; it prints `read whole by iptables`. Any other table prints `NOT read`, whatever its name: a name alone does not make a table iptables' own.

   These lines name tables, targets and counts, never an address. Stop here, with the jobs on GitHub, for any of these: a port forward, a NAT rule, UPnP, a backend other than `legacy` or `nf_tables`, a `NOT read` line or a `holds the run` line. A rule that holds the run can carry a runner's connection past the policy on a port the probe does not try, so the run order cannot show the boundary while one is there. Turning one off is a separate decision, not part of this run order.

3. **Create the policy switched off.** First check that the Policy Table lists no policy under the table's name, switched on or off. If one is there, stop and create nothing: [Rollback](#rollback) could not tell this run's policy from it. Then, in Settings, Policy Engine, create the policy as the table says and save it switched off. Next, find its id. In the same browser, signed in to the console at the router's home address, open `https://<the router's home address>/proxy/network/v2/api/site/default/firewall-policies`, the list of policies the Network application itself reads. Find the one entry whose `name` is the table's name, note its `_id`, and check that it reads `"enabled": false`. Keep only the id, since the entries hold addresses. The id stays the policy's whatever happens to its name, and it is how step 5 and Rollback know this run's policy. If the entry reads `"enabled": true`, take it out as [Rollback](#rollback) steps 3 and 4 say, and stop. If the list does not show exactly one entry under the name, stop and switch nothing on: no id ties a policy to this run, so Rollback cannot take one out, and what the console saved is unresolved until you find out in the console, with the jobs on GitHub. Open it again and check that every setting reads as the table says, Match Opposite included. In Zones, click the Internal to Gateway cell: the list below shows this policy once, and no custom Allow from Internal to Gateway sits above it. If one does, use Reorder to put this policy first.
4. **Probe before.** Step 8's probe with `before` prints `probe before passed`, after `baseline valid`: every target's 443 opens, its 22 opens or is refused, the pod's traffic leaves from one of the targets, every host the jobs download from answers and every download comes through. Without a valid baseline, a refusal after the policy cannot be told from a port that was never open, so stop here and take the policy out as [Rollback](#rollback) steps 3 and 4 say.
5. **Switch it on.** First read the policy list again: the entry with the noted `_id` still has the table's name and reads `"enabled": false`, and no other entry has that name. Switch the policy on, then read the list once more: the same `_id`, under the same name, now reads `"enabled": true`, and still no other entry has the name. Then open the policy again: every setting still reads as the table says, and the Internal to Gateway cell still shows it once with no custom Allow above it. If anything else changed, take the policy out as [Rollback](#rollback) steps 3 and 4 say, and stop.
6. **Probe after.** The probe with `after` and the same two variables prints `probe after passed`, after `boundary held`: every target port refused, every host answering and every download coming through. `boundary not held` means a target or the API still opened; `inconclusive` means something timed out, failed or was not what the run was pinned to. Either way the jobs stay on GitHub.
7. **The policy's log.** In the UniFi Network application, the policy's log shows, between the `started` and `finished` times the second probe printed, a rejected connection from the node to each target on 443 and on 22: one entry for each `router<n> <port>` line, where `router<n>` is the n-th address in `PROBE_TARGETS`. Match the entries against the addresses yourself, and keep only one line per entry with the label, the port and the time, such as `router1 443 rejected 2026-12-24T14:02:11Z`. A target and port with no entry in that window, or an entry from another policy, fails this step: that refusal is not shown to be this policy's.
8. **Services keep the router.** UnPoller, Home Assistant's UniFi integration and the node still reach the router at its home address. From Grafana, with `gcx`, over the 30 minutes after the policy was switched on:

   - `changes(unpoller_device_wan_receive_bytes_total[10m]) > 0` holds throughout. Only fresh reads of the router change it.
   - `homeassistant_entity_available{entity="sensor.udm_pro_cpu_utilization"}` stays 1 throughout, and the entity's value changes after the policy was switched on: `changes(homeassistant_sensor_unit_percent{entity="sensor.udm_pro_cpu_utilization"}[30m])`, read 30 minutes after the switch, is above 0. The value is the router's CPU load, which only a new read of the router changes. `homeassistant_last_updated_time_seconds` is no such sign: a change to the entity's attributes alone moves it too. A value that has not changed yet is no failure and no pass. Step 8 then stays inconclusive, with the jobs on GitHub, until a later read shows it changed with the entity still available. `up{job="hass"}` alone shows only that Home Assistant's own metrics answer.
   - The node's own traffic through the router is the second probe's: every `reach` line answered and every `fetch` line came through, which takes the node's name lookups and its route to the internet.

   The probe's own lines are in VictoriaLogs too (`kubernetes.pod_name:="egress-probe-"*`).

Steps 1 to 7 use the UniFi console, an SSH session on the UDM or pods in `arc-runners`, so the cluster's owner does them. Step 8 only reads Grafana, which the crew's read-only `gcx` token covers. If step 6, 7 or 8 fails, take the policy out as [Rollback](#rollback) says; with the jobs never moved, the drain there is already done.

The proof kept from these steps names no address and holds no credential: what each console check showed, the probe's lines, the log entries as label, port and time, the rule reads' backend, read lines and counts, the policy's `_id`, and the Grafana results. Never keep a picture of the console's Internet settings or of the raw policy log, the NAT lines or the SSH session. When the steps are done, run `unset PROBE_NODE PROBE_TARGETS`.

### Keeping the boundary

The policy covers the runner pods only while all of these stay as the run order found them: the router forwards no port, translates no destination and hands no packet to a program, UPnP is off, the runner pods run on `k8s-main` only (the scale set's `nodeSelector`), the node keeps its address by a fixed IP on the router and its traffic to the internet goes through the router, and no custom Allow from Internal to Gateway sits above the policy. Before changing any of them, or the policy itself, delete `C4_RUNNER_LINUX` and take the policy out as [Rollback](#rollback) says. Set it again only after the run order has passed again from its first step. A changed address of the router's internet connections needs nothing: the policy matches every router address but the home one, not a list.

### Rollback

Taking the policy out opens the router's other addresses to the runner pods again, and deleting the variable only routes jobs that have no runner yet. So:

1. Delete `C4_RUNNER_LINUX` in control4-drivers.
2. Wait until the repository's Actions page shows no job queued or running on `control4-drivers-linux`, and `kubectl get pods -n arc-runners` lists no runner pod.
3. If the run order stopped before step 3 created the policy, there is nothing to take out. Otherwise open the policy list of run order step 3 in the browser and find the entry whose `_id` that step noted. It must have the table's name, and no other entry may have that name, since the Policy Table shows policies by name. Delete the policy under that name in the Policy Table, and no other. If step 3 noted no id, no entry has the noted id, that entry has another name, or another entry has the name, stop and delete nothing. A missing id is no proof that the policy is gone. Which policy this run made is then unresolved: keep the variable unset and find out in the console first.
4. Check that it is gone: in the list again, no entry has that `_id` or the table's name, and the list holds one entry fewer than before the delete. Leave every other policy where it is, one that rejects or blocks the node included.

### What is not proven

Nothing in this repository reads or writes the router, so its tests cannot show the policy. The probe's own test runs it against a stand-in router (see [Network](#network)). Not proven until the run order has run: that the console keeps Match Opposite on a Gateway zone address, that the router evaluates every custom policy before its built-in ones, that the console's Internet settings list every internet connection the router has, that the reads of step 2 list every rule the router applies, iptables included when its tables are nftables ones, that the policy list of step 3 keeps a policy's `_id` for as long as the policy exists and shows whether it is on, and that the Home Assistant entity of step 8 changes its value only on a read that reached the router and goes unavailable when the integration loses the router. An internet connection that is down has no address to probe; the policy covers it once it comes up.

## Trust

A job's code runs in a runner pod on the same node as the home services. The pod is not privileged, its service account has no permissions and no API token is mounted in it, and it reaches only the cluster DNS and public addresses other than the home's own (see [Network](#network)). `control4-drivers` is a private repository, so a forked pull request does not run there unless Settings, Actions, General, Fork pull request workflows has "Run workflows from fork pull requests" turned on. Keep it off, and treat everyone with write access to the repository as someone who can run code on this node.

## Checking

```sh
kubectl get pods -n arc-runners        # empty while idle, one pod per running job
kubectl get autoscalingrunnerset,ephemeralrunner -n arc-runners
kubectl get autoscalinglistener -n arc-systems
kubectl logs -n arc-systems deploy/arc-controller
kubectl logs -n arc-runners <pod> -c egress    # "egress rules loaded, nameservers: ..." while the pod exists
```

## Moving the cluster to another node

The scale set's `nodeSelector` runs every runner pod on `k8s-main` and nowhere else. The pod's one volume is the `runner-egress` ConfigMap, which ties it to no node. The router's cluster node policy names that node's address, and the router keeps the address for it as a fixed IP, so a runner pod on another node, or on this node under another address, would not be covered. A pod waits rather than run on another node. Before moving the runners to another node, or changing this node's address, its fixed IP or its route to the internet, delete `C4_RUNNER_LINUX` and take the policy out as [Rollback](#rollback) says. Then update `k8s/ip` in 1Password and the `nodeSelector` here, and follow the [run order](#run-order) again from its first step, the policy and both probe runs included, before setting the variable again. After a move, check that the new node's CPU and memory leave room for the capacity table above, then run one CI job and confirm a pod appears and is deleted afterwards.
