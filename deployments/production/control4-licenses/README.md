# Control4 license service

Runs `ghcr.io/andrew-codes/control4-license-service`, which [`andrew-codes/control4-drivers`](https://github.com/andrew-codes/control4-drivers) builds, at `https://drivers.andrew.codes`. That repository's README documents the service's settings.

| Part        | Where                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Public port | 8080, reached only through the Cloudflare tunnel (`infrastructure/production/cloudflared/config.yaml`)                          |
| Owner page  | 8081, on the tailnet only, at `https://c4.smith-simms.family` through the [gateway](../../../README.md#access-model)            |
| Data        | PVC `control4-licenses-data` on `truenas-iscsi`, in the [nightly offsite backup](../../../infrastructure/base/velero/README.md) |
| Secrets     | `control4-licenses` (lease key and owner password)                                                                              |
| Alert       | `LicenseServiceUnreachable`, after an hour without an answer at the public address                                              |

The image is pinned to a commit. To update it, change the tag in `deployment.yaml`.

To go back to an earlier image, set the tag to that commit and merge. The migrations so far only add tables, so an earlier image runs on the newer data. Before changing the tag, take an on-demand backup from the `velero-offsite` schedule (see [Offsite backup](../../../infrastructure/base/velero/README.md)), and restore only if the data itself is damaged.

The DNS record for `drivers.andrew.codes` is a proxied CNAME to the tunnel, made by hand in Cloudflare. `c4.smith-simms.family` must never get a public record: it is a Pi-hole record (`apps/pihole`, `yarn nx dns-records pihole`). The service takes the owner page's forms only from `OWNER_URL` in `deployment.yaml`, so change that together with the host in `infrastructure/production/gateway/ingresses.yaml` and the redirect in `helm-release.yaml` beside it.

How to move the service to another host and how to replace the lease key: [Control4 license service](https://smithsimms.atlassian.net/wiki/spaces/HA/pages/319979575) in Confluence.

## Secrets

`control4-licenses` is sealed from the 1Password item `control4-licenses`, as every other secret (`yarn nx g @ha/secrets:seal production`). The item's spare lease key stays out of the cluster.

The pod reads it only when it starts: `kubectl rollout restart deploy/control4-licenses`. It exits at once, naming the entry, when the lease key or the owner password is blank.
