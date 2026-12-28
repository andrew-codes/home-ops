# Home Ops

This mono-repo consists of all the applications and services used in my home lab and automation of my home. Some features of this repo include:

- automated provisioning and deployment of services on Proxmox and K8s cluster
- the remodel site and the Control4 license service are the only services exposed to the Internet, through a Cloudflare tunnel; everything else is reachable on the tailnet only (see [Access model](#access-model))
- Grafana is also reachable on the tailnet through the [Tailscale Kubernetes operator](infrastructure/base/tailscale-operator/README.md), for CLI and agent use
- service configuration and secrets are managed by a 1Password vault
- centralized logging, metrics, and monitoring

Most `nx` commands in this repository read the 1Password vault `home-ops`. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see it, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

## Access model

Two names go through the Cloudflare tunnel (`infrastructure/production/cloudflared/config.yaml`). The tunnel's catch-all returns 404.

| Public name                  | Serves                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remodel.smith-simms.family` | the remodel site                                                                                                                                   |
| `drivers.andrew.codes`       | the public port of the Control4 license service ([`deployments/production/control4-licenses`](deployments/production/control4-licenses/README.md)) |

Everything else is tailnet-only, including the license service's owner page at `c4.smith-simms.family`, which has its own port behind the gateway:

- Pi-hole holds exact-name A records for `ha`, `grafana`, `zwave`, `ps`, `nas`, `synology`, `homebox` and `c4` under `smith-simms.family` (`apps/pihole`, `yarn nx dns-records pihole`). They point at the `home-gateway` Tailscale address held in the 1Password item `home-gateway`, field `ip`.
- That address is the Tailscale operator proxy in front of the Traefik gateway (`infrastructure/production/gateway`), tagged `tag:home-gateway`. Traefik terminates TLS with a Let's Encrypt wildcard certificate for `*.smith-simms.family` and routes by host name. The gateway's Service has no node ports, because those would answer on the home network too.
- In the Tailscale admin console (not managed as code), `tag:home-gateway` needs a tag owner (`tag:k8s-operator`), and a grant must let the owner's users or devices reach `tag:home-gateway` on ports 443 and 80. Devices away from home also need split DNS for `smith-simms.family` to both Pi-holes.
- A device that is off the tailnet or does not use Pi-hole cannot reach these names. They no longer resolve in public DNS.
- A device on the home network cannot use the Kubernetes node as a router into the cluster. The [home guard](infrastructure/base/home-guard/README.md) drops routed IPv4 unicast packets that arrive on the node's home or storage network interface for any address but the node's own, before Kubernetes rewrites the destination, so pod, Service and tailnet gateway addresses do not answer. It also drops Flannel's tunnel port (UDP 8472) on the home interface. It does not filter multicast, broadcast or IPv6. One exception: after a forced exit leaves the guard's table loaded and the registry then does not answer, the next start lifts that table for one registry check ([recovery](infrastructure/base/home-guard/README.md#recovery-after-a-forced-exit)). Node ports, the Home Assistant port and the Kubernetes API use the node's own address and stay open to the home network.

Break-glass, when the gateway, Tailscale or Pi-hole is down: reach the services directly from the LAN or through the subnet router.

| Service        | Direct address                                                  |
| -------------- | --------------------------------------------------------------- |
| Home Assistant | the Kubernetes node IP, port 8123 (it runs on the host network) |
| TrueNAS        | `http://10.5.90.74`                                             |
| Synology       | `http://10.5.113.53:5000`                                       |
| Proxmox        | `https://10.1.0.100:8006`                                       |

## Flux artifact

The workflow [`flux-artifact.yml`](.github/workflows/flux-artifact.yml) publishes `clusters/`, `infrastructure/` and `deployments/` (every path a Flux Kustomization uses) to `ghcr.io/andrew-codes/home-ops-flux`, tagged `latest` and the short commit SHA. It publishes a commit only after that commit's own tests pass: the main build, "Publish affected apps", calls it once they have. The package is public, so Flux pulls it with no credentials.

Flux reads the artifact instead of cloning the repo (a clone of `main` carries about 240 MB of committed `.yarn/cache`, and it timed out at half that size):

- `OCIRepository` `default-oci` ([`clusters/production/oci-source.yaml`](clusters/production/oci-source.yaml)) follows the `latest` tag every minute.
- Every Kustomization in [`apps.yaml`](clusters/production/apps.yaml) and [`infrastructure.yaml`](clusters/production/infrastructure.yaml) uses it as its `sourceRef`.
- `GitRepository` `default` stays the source of Flux's own `default` Kustomization (`clusters/production/default/gotk-sync.yaml`, generated by `flux bootstrap`). It clones the branch [`flux-manifests`](#flux-manifests-branch), not `main`. That Kustomization still applies `clusters/production` from git, so a bad artifact cannot lock the cluster out.

A change to `infrastructure/` or `deployments/` reaches the cluster after the "Publish Flux artifact" job in the main build of its merge commit finishes, about 20 minutes after the merge. When the tests fail, nothing is published and `latest` stays where it was. The next commit whose tests pass brings that change with it. `clusters/production` is the exception: the `default` Kustomization applies it from `flux-manifests`, which does not wait for the tests. A Kustomization added there reports its path as missing until the artifact that holds it is published. Check with `kubectl get ocirepositories -n default` (`REVISION` shows `latest@sha256:...`, `READY` is `True`) and `kubectl get kustomizations -n default`.

Main builds can finish out of order. When an older commit's tests end after a newer commit was published, the older one gets its short SHA tag and `latest` stays on the newer one. If `latest` names no commit, for example after a push by hand, the job fails and leaves it in place. To repair it, find the newest commit on `main` whose tests passed, and tag its short SHA as `latest` with `flux tag artifact`. That is not always the short SHA that was pushed last.

To publish again without a new merge, restart the failed jobs of the main build. The tests that passed do not run again. You can also run the "Publish Flux artifact" workflow by hand on `main`: it runs all tests first. On any other branch it publishes nothing.

Rollback: set `sourceRef` back to `kind: GitRepository`, `name: default` on the Kustomizations in `apps.yaml` and `infrastructure.yaml` (a find and replace of `kind: OCIRepository` / `name: default-oci`) and merge. The `default` Kustomization applies that from `flux-manifests`, so it works even when the artifact is broken. To pin a known good artifact instead, set `spec.ref.tag` on `default-oci` to a short commit SHA.

## flux-manifests branch

The branch `flux-manifests` holds `clusters/`, `infrastructure/` and `deployments/` of `main` and nothing else, so a download is under 1 MB however large `.yarn/cache` grows. The workflow [`flux-manifests.yml`](.github/workflows/flux-manifests.yml) writes it on every push to `main`, without waiting for the tests, with [`publish-flux-manifests.sh`](scripts/bin/publish-flux-manifests.sh). Flux reads the change about a minute after the merge. There is a new commit only when the three folders changed, and each names the commit it copies in `Source-Commit:`. That is a `main` commit, except for the copies published from the pull request that added the branch, before its merge: they name that pull request's commits, and the last of them stays the newest until the folders change. Do not commit to the branch yourself.

To publish again, run the "Publish Flux manifests" workflow by hand. Run the script yourself only when GitHub Actions cannot publish, and only after the workflow has stopped. The two must take turns: when a later run of the workflow finds nothing to change, a script run still in progress can push older manifests after it.

1. Disable the workflow, then list the runs that have not completed. Cancel each one, and list again until the command prints nothing and reports no error. If you cannot confirm that, do not run the script. `--all` is needed because `gh` otherwise leaves out a disabled workflow.

   ```bash
   gh workflow disable flux-manifests.yml
   for status in queued in_progress requested waiting pending; do
     gh run list --all --workflow flux-manifests.yml --status "$status" --json databaseId --jq '.[].databaseId'
   done
   gh run cancel <run-id>
   ```

2. In a full clone, publish exactly what `origin/main` holds:

   ```bash
   git fetch origin main &&
     git switch --detach origin/main &&
     scripts/bin/publish-flux-manifests.sh
   ```

3. When the script has ended, enable the workflow and run it once, which publishes anything merged meanwhile:

   ```bash
   gh workflow enable flux-manifests.yml &&
     gh workflow run flux-manifests.yml
   ```

To point Flux back at `main`, revert the change of `branch:` in [`gotk-sync.yaml`](clusters/production/default/gotk-sync.yaml) and merge; the workflow carries the revert to `flux-manifests`, where Flux reads it. A rebuild with `resource-fluxcd:provision` takes the branch from that file, so it keeps the rollback. If neither the workflow nor the script can write the branch, merge the revert and then change the live source once. Flux keeps it, because `main` then names `main` too:

```bash
kubectl patch gitrepository default -n default --type merge -p '{"spec":{"ref":{"branch":"main"}}}'
```

## Tests that need Ansible

Many tests run `ansible-playbook`. Where it is missing, they fail with a message that names it, because a skip would let a run pass that tested almost nothing. The `lint` targets need it too.

If Ansible is not expected on a computer, such as on native Windows, set `HOME_OPS_TESTS_WITHOUT_ANSIBLE=1` for the run. The tests that need `ansible-playbook` are then skipped, and all other tests still run. Any other value counts as not set. Where `ansible-playbook` is installed, the variable changes nothing.

[`packages/ansible/testing`](packages/ansible/testing) holds the check for Python (`needs_ansible.py`), for Jest (`needs-ansible.ts`) and for shell tests (`needs-ansible.sh`). Mark only the tests that need Ansible, so that the others still run with the variable set.

## Machine operations

Run each machine's provision and deploy steps separately, in the order its runbook lists. Nx
project dependencies can share files and select affected tests. They do not make another project's
live operations prerequisites. Keep local build and packaging prerequisites in `dependsOn`.

To inspect a plan without running any task, append `--graph=stdout`. For example:

```bash
yarn nx run resource-windows-ci:provision --graph=stdout
```

## Deploy exclusions

`yarn deploy/all` fans a `deploy` out across every project except the ones named in the `--exclude` flag of the `deploy/all` script in [`package.json`](package.json). That flag is the authoritative list; nothing else in the repo repeats it.

Everything on it configures machines rather than a cluster service: each sets up one laptop, desktop, server or VM. They are excluded as a class because:

- Setting a machine up is a deliberate, one-at-a-time action rather than a fleet deploy. These runs prompt: `darwin-rebuild switch`, `sudo`, `mas` and account creation all want an answer at the terminal.
- They only succeed on their own hardware with their own environment variables set, and exit non-zero anywhere else - which fails the whole fan-out.
- A machine that is off, asleep, or off the network fails the fan-out too, and personal machines are off far more often than servers are.

Keep the exclusion. JSON cannot carry a comment, which is why the reasoning is recorded here instead of beside the script. Each excluded project's own `README.md` says, under **Nx targets**, why that particular machine is on the list. Adding another machine means extending the `--exclude` flag and writing that note in the new project's README - not editing this section.

## Documentation

Full project documentation lives on the [Home Ops docs site](https://smithsimms.atlassian.net/wiki/spaces/HA/overview).
