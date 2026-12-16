# Control4 license service

Runs `ghcr.io/andrew-codes/control4-license-service`, which [`andrew-codes/control4-drivers`](https://github.com/andrew-codes/control4-drivers) builds, at `https://drivers.andrew.codes`. That repository's README documents the service's settings.

| Part        | Where                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Public port | 8080, reached only through the Cloudflare tunnel (`infrastructure/production/cloudflared/config.yaml`)                          |
| Owner page  | 8081, on the tailnet only, at `https://control4-licenses.<tailnet>.ts.net/owner`                                                |
| Data        | PVC `control4-licenses-data` on `truenas-iscsi`, in the [nightly offsite backup](../../../infrastructure/base/velero/README.md) |
| Secrets     | `control4-licenses` (lease key and owner password) and `control4-licenses-owner-url`                                            |
| Alert       | `LicenseServiceUnreachable`, after an hour without an answer at the public address                                              |

The image is pinned to a commit. To update it, change the tag in `deployment.yaml`.

The DNS record for `drivers.andrew.codes` is a proxied CNAME to the tunnel, made by hand in Cloudflare.

How to move the service to another host and how to replace the lease key: [Control4 license service](https://smithsimms.atlassian.net/wiki/spaces/HA/pages/319979575) in Confluence.

## Secrets

`control4-licenses` is sealed from the 1Password item `control4-licenses`, as every other secret (`yarn nx g @ha/secrets:seal production`). The item's spare lease key stays out of the cluster.

`control4-licenses-owner-url` holds the owner page's address, which contains the tailnet name. It is sealed by hand:

```sh
kubectl create secret generic control4-licenses-owner-url --namespace default --dry-run=client -o yaml \
  --from-literal=owner-url=https://control4-licenses.<tailnet>.ts.net |
  kubeseal --format yaml --cert resources/sealed-secrets/keys/production.pub \
  > deployments/production/control4-licenses/owner-url-sealed.yaml
```

The pod reads both only when it starts: `kubectl rollout restart deploy/control4-licenses`. It exits at once, naming the entry, when the lease key or the owner password is blank.
