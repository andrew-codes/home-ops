# Tailscale Kubernetes operator

The operator gives a Service or Ingress its own tailnet device, a MagicDNS name and a Tailscale-issued HTTPS certificate. Grafana has one: [`deployments/base/grafana/ingress.yaml`](../../../deployments/base/grafana/ingress.yaml) serves it at `https://grafana.<tailnet>.ts.net`, so the Grafana CLI (`gcx`) works from any tailnet machine. Browsers reach `https://grafana.smith-simms.family` through the `home-gateway` LoadBalancer Service (`infrastructure/production/gateway`, tag `tag:home-gateway`); Grafana is no longer exposed through the Cloudflare tunnel. The Proxmox LXC in `apps/tailscale` (subnet router and exit node) is not involved.

Flux runs the operator through the `tailscale-operator` Kustomization in [`clusters/production/infrastructure.yaml`](../../../clusters/production/infrastructure.yaml). That Kustomization lives in the `default` namespace and installs the operator into the `tailscale` namespace. Until the OAuth secret below is sealed and committed, the operator pod cannot start and that Kustomization stays unready. Only the home gateway depends on that Kustomization, and the Grafana Ingress does nothing without the operator.

## Version and upgrades

The HelmRelease pins the chart version. The operator image and the proxy images it creates (the Grafana Ingress proxy and the `home-gateway` proxy) follow the operator's own release, so they all move together. The current pin is chart `1.106.6`, with the operator and default proxy images at `v1.106.6`.

To upgrade, pick the newest stable chart at `https://pkgs.tailscale.com/helmcharts/index.yaml` and set `spec.chart.spec.version`. After the change merges, check that Flux reports the HelmRelease Ready at the new version, that the operator pod and both proxies run the new image, and that each proxy keeps its tailnet device. Then check Grafana over the tailnet and a gateway route.

To roll back, set `spec.chart.spec.version` to `1.104.7`, the previous matched release. Its chart archive is `tailscale-operator-1.104.7-1794525520-55d1df3c16b2ac1871908b78f37b4c341b963b3bb626ab1c18ed48b69620ef8b.tgz`, with sha256 `55d1df3c16b2ac1871908b78f37b4c341b963b3bb626ab1c18ed48b69620ef8b`. The chart's CRDs are templates, so Helm applies them with each release, upgrade and rollback alike. The `crds: CreateReplace` setting in the HelmRelease covers only a chart's `crds/` directory, which this chart does not use.

Chart `1.106.6` stops rendering the static `proxies` Role and RoleBinding that `1.104.7` rendered. The `proxies` ServiceAccount stays. The operator already held `roles` and `rolebindings` permissions in `1.104.7`, and it creates each proxy's account and Role itself. So after the upgrade each proxy gets its own account and Role, and restarts once while it migrates. Check that each proxy comes back Ready and keeps its tailnet device, since the proxies store their state in Secrets.

## One-time setup

1. **Tailscale admin, DNS:** enable MagicDNS and HTTPS Certificates for the tailnet.
2. **Tailscale admin, access controls:** add the tag owners and an access rule.
   - `tagOwners`: `tag:k8s-operator` owned by `autogroup:admin`, and `tag:k8s` owned by `tag:k8s-operator`.
   - A grant or ACL that lets the users or devices that run agents reach `tag:k8s` on port 443.
   - For the home gateway: `tag:home-gateway` owned by `tag:k8s-operator`, and a grant that lets the owner's users or devices reach `tag:home-gateway` on ports 443 and 80. Without the tag owner the gateway Service gets no tailnet address.
3. **Tailscale admin, OAuth client:** create an OAuth client with the scopes the operator docs list (Devices Core, Auth Keys and Services, each Read and Write) and the tag `tag:k8s-operator`.
4. **1Password:** create the item `tailscale-operator-oauth` in the `home-ops` vault with the text fields `client-id` and `client-secret`. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first. `OP_VAULT=home-ops yarn nx g @ha/secrets:1password` scaffolds the empty item. Fill in the client ID and secret.
5. **Seal and commit:**

   ```sh
   OP_VAULT=home-ops yarn nx g @ha/secrets:seal production
   ```

   This writes `infrastructure/production/tailscale-operator/tailscale-operator-oauth-sealed.yaml` and lists it in that directory's `kustomization.yaml`. The secret is sealed for the `tailscale` namespace and is applied by the `tailscale-operator` Kustomization, not by the shared `secrets` one, because the namespace does not exist before this Kustomization creates it.

6. **Merge and let Flux apply.** A device named `grafana` appears in the Tailscale admin.
7. **Grafana:** create a service account for CLI use (Viewer role for read-only) and add a token.
8. **Each machine that runs `gcx`:** join the tailnet, then point `gcx` at the tailnet URL and log in once so the token goes into the OS keychain:

   ```sh
   gcx config set stacks.home.grafana.server https://grafana.<tailnet>.ts.net
   gcx config set contexts.default.stack home
   gcx login
   ```

   Follow the installed `gcx` version's docs for the exact login flags. If the server URL changes, `gcx` clears the stored credential and needs a new login.

Tailnet policy is edited by hand in the Tailscale admin. It is not managed as code in this repo.
