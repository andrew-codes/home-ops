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

### Replacing the owner password

`scripts/bin/rotate-control4-owner-password.sh` writes a new random password into the item's `owner-password` field and seals it. The password never reaches a command line, the output or a file. Run it from a checkout of this repository on a branch created from the latest `main`:

1. Create the branch from `main` and push it.
2. Run `ROTATE_BRANCH=<branch> scripts/bin/rotate-control4-owner-password.sh` with the branch checked out at its tip and a clean working tree. It pushes one commit that changes `control4-licenses-sealed.yaml` and sets the `checksum/owner-password` annotation in `deployment.yaml` to the digest of the new ciphertext.
3. Open a pull request from the branch and merge it. Flux applies the sealed secret and the changed annotation. The changed pod template makes the Deployment recreate the pod, which reads the new password on start. No manual restart is needed.
4. Check that the pod is Ready and started after the secret was updated, and that `/v1/keys` is unchanged. Existing dealer links are not affected by the password: they are stored as hashes of random tokens, not derived from it.

The vault holds the new password as soon as step 2 writes it. If the command fails after that, the sealed file still holds the old password, so run the command again. The helper tests and the end-to-end test are `scripts/tests/rotate-control4-owner-password.test.sh`.
