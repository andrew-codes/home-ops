# Control4 license service

Runs `ghcr.io/andrew-codes/control4-license-service`, which [`andrew-codes/control4-drivers`](https://github.com/andrew-codes/control4-drivers) builds, at `https://drivers.andrew.codes`. That repository's README documents the service's settings.

| Part        | Where                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Public port | 8080, reached only through the Cloudflare tunnel (`infrastructure/production/cloudflared/config.yaml`)                           |
| Owner page  | 8081, on the tailnet only, at `https://c4.smith-simms.family` through the [gateway](../../../README.md#access-model)             |
| Data        | PVC `control4-licenses-data` on `truenas-iscsi`, in the [nightly offsite backup](../../../infrastructure/base/velero/README.md)  |
| Secrets     | `control4-licenses` (lease key, owner password, the Google client secret of the calendar sign-in and the mail token of accounts) |
| Alert       | `LicenseServiceUnreachable`, after an hour without an answer at the public address                                               |

The service holds the wrong-code counts of the `/calendar` and `/steam` code boxes in memory, at most 100,000 in an hour. Each count names a caller's network address. Images built from control4-drivers commit `e3e0bbc` or later never write them to `/data`. Until the one-time vacuum of `licenses.db` below has run, a backup can still hold them in freed pages, even one taken after that move. Backups taken before `e3e0bbc` can hold them as live records. A restart of the pod starts the hour's counts over.

The image is pinned to a commit. To update it, change the tag in `deployment.yaml`.

The service takes a new release only from the release workflow of `control4-drivers`. The image built from `eb6a840` takes each release as one manifest and one `file` part per file, the form that workflow sends; an image built before `eb6a840` reads only a single `package` part, so it refuses a release sent that way. Restoring an earlier image therefore also needs the release workflow to match it. Driver releases built from control4-drivers commit `518bc7a` on put the driver's title in their signed manifest, and only an image built from `518bc7a` or later takes it.

To go back to an earlier image, set the tag to that commit and merge. The migrations so far only add tables, so an earlier image runs on the newer data: migration 0007 (`release_parts`, added by the image built from `eb6a840`) is one of them. A local check on a scratch copy ran the image built from `67a00942` on a database the image built from `eb6a840` had migrated, and that image answered with the same key id. It covers one scratch database only, not production data. After a tag revert, check that the pod is Ready and that `/v1/keys` gives the same key id as before. Use the backup only for data that is verified damaged. The image built from `d84de7fc` also rewrites `licenses.db` once, at its first start, to clear callers' addresses that an earlier image left in freed pages. Rolling the image back to `518bc7a` keeps the cleared file, but an image built before `e3e0bbc` writes the wrong-code counts to `/data` again. To restore the data itself, only when it is damaged, use the volume snapshot or a Velero backup taken before this move. A backup taken before the rewrite can still hold the addresses it cleared, so treat it as sensitive. An image built before `518bc7a` refuses a release whose manifest has a title. The release workflow creates the GitHub release first, so that release stays out of the catalog until the service runs `518bc7a` or later and the workflow runs again. Titled releases already in the catalog stay there. An image built before control4-drivers commit `e3e0bbc` saves the wrong-code counts on `/data`, where the nightly backup copies them, while `/calendar/privacy` says they go when the clock hour ends. An image built before `c22a1b7` also saves pending calendar sign-ins there, so go back that far only while `CALENDAR_PROVIDERS` is not set. Before changing the tag, take an on-demand backup from the `velero-offsite` schedule (see [Offsite backup](../../../infrastructure/base/velero/README.md)), and restore only if the data itself is damaged.

The DNS record for `drivers.andrew.codes` is a proxied CNAME to the tunnel, made by hand in Cloudflare. `c4.smith-simms.family` must never get a public record: it is a Pi-hole record (`apps/pihole`, `yarn nx dns-records pihole`). The service takes the owner page's forms only from `OWNER_URL` in `deployment.yaml`, so change that together with the host in `infrastructure/production/gateway/ingresses.yaml` and the redirect in `helm-release.yaml` beside it.

How to move the service to another host and how to replace the lease key: [Control4 license service](https://smithsimms.atlassian.net/wiki/spaces/HA/pages/319979575) in Confluence.

## Accounts

A person signs in at `https://drivers.andrew.codes/account` with a code mailed to their address. Registering a waiting house approves it in place of the owner. Until the License Manager release that shows a one-time code on its tile ships (SCR-406), a person cannot register a house themselves: the owner lets each waiting house in on the owner page, as before. After that release a person registers a house with the code the tile shows. The service's own README (`andrew-codes/control4-drivers`) documents the rules.

| Setting           | Where                                  | What it is                                                                                                                   |
| ----------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `MAIL_ACCOUNT_ID` | `deployment.yaml`                      | The Cloudflare account that owns the sending domain.                                                                         |
| `MAIL_FROM`       | `deployment.yaml`                      | `accounts@drivers.andrew.codes`.                                                                                             |
| `MAIL_API_TOKEN`  | Sealed key `mail-api-token` (optional) | A Cloudflare API token with the one permission Email Sending: Edit. Without it accounts stay off and `/account` answers 404. |

Accounts are on only when all three are set. The pod reads the token only at start, so after the sealed secret first lands or changes, run `kubectl rollout restart deploy/control4-licenses`.

**Sending domain.** `drivers.andrew.codes` is onboarded in Cloudflare under Email Service, Email Sending. Its MX, SPF, DKIM and DMARC records sit at `cf-bounce.drivers.andrew.codes`, `cf-bounce._domainkey.drivers.andrew.codes` and `_dmarc.drivers.andrew.codes`, so the change was meant to touch only the subdomain: the proxied tunnel CNAME at `drivers.andrew.codes` and the Microsoft 365 mail records of `andrew.codes` were not to change. The zone went from 17 to 23 records, the six new ones being those sending records. Record values were not kept before the change, so an edit of an existing record's value is not ruled out by what was kept; compare the zone with Cloudflare's history if that matters. The DMARC policy at the subdomain is `p=reject`.

**Free plan.** Cloudflare sends only to verified destination addresses (Email Service, Email Routing, Destination addresses), each confirmed by a link mailed to it. Sending to anyone needs Workers Paid. Add an address there before adding it on the owner page, or its codes never arrive.

**HTTPS only.** The Cloudflare redirect rule "Account HTTP to HTTPS" on the `andrew.codes` zone sends `http://drivers.andrew.codes/account` and the paths below `/account/` to HTTPS with a 301, as the calendar rule does for `/calendar`. Like it, it is made by hand in Cloudflare, outside this repo, and drops the query string. The service does not check the scheme itself, so keep the rule in place. The rule matches the path `/account` or a path starting with `/account/`, so `/accounting` is not redirected.

**Closed registration.** Only addresses added on the owner page can sign in, and every other address sees the same page and gets no mail. Leave Anyone may register off until the service has moved off the home cluster (HOO-450). The owner page stays on the tailnet: `/owner` answers 404 at the public address.

**Rotating the token.** Make a new token in Cloudflare (My Profile, API Tokens) with Email Sending: Edit, put it in the 1Password field `mail-api-token` of the item `control4-licenses`, seal it as under [Secrets](#secrets) keeping only the `mail-api-token` line, merge, restart the pod, then ask for a sign-in code for an added address and check that the mail arrives. Only then delete the old token in Cloudflare: pod readiness never checks mail, so a rejected replacement would otherwise leave no working token.

**Backups.** The service keeps sign-in codes, registration-code hashes and wrong-try counts in memory and never in `/data`, so the nightly backup holds the durable account records only: each account's address, when it was made and last signed in, the hash of each signed-in browser and which houses it holds. A restart of the pod ends the codes in progress.

**Someone lost their mailbox.** The mailbox is the recovery, so there is no reset link. Ask the person to open the License Manager of their house and press Check for updates at a time you agree. On the owner page, confirm that check-in appears for that house, then release the house from its account. The person signs in with their new address (add it on the owner page first, and verify it in Cloudflare while the free plan applies) and registers the house, or you let it in on the owner page until the tile release ships. Releasing sends no mail: the service does not tell the old address.

**Moving the service.** The mail settings go with it: set the same three on the new host, and the account data moves with `licenses.db`.

## Calendar sign-in

Both providers are off. `CALENDAR_PROVIDERS` is not set in `deployment.yaml`, so the `/calendar` page loads but the service refuses every sign-in. Name `google`, `microsoft` or `google,microsoft` in it only after the check below holds.

| Setting                | Where                                        | What it is                                                                                                                      |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`     | `deployment.yaml`                            | The public ID of the Google app (project `calendar-sign-in`).                                                                   |
| `GOOGLE_CLIENT_SECRET` | Sealed key `google-client-secret` (optional) | Google renews sign-ins with it. Without it the service refuses Google sign-ins; the license service and Microsoft keep running. |
| `MICROSOFT_CLIENT_ID`  | `deployment.yaml`                            | The public ID of the Microsoft app. Microsoft needs no secret.                                                                  |

Both providers return to `https://drivers.andrew.codes/calendar/return`.

The Microsoft app's delegated permissions are set on its registration in Microsoft Entra (API permissions), not in this repository: `Calendars.ReadWrite`, `Calendars.Read.Shared`, `User.Read` and `offline_access`. Add or remove one there by hand, then check the list again. The service sets the scopes it asks for itself (`MICROSOFT_SCOPES` in [control4-drivers](https://github.com/andrew-codes/control4-drivers) `packages/license-service/src/calendar.ts`); the list should hold every one of them, because an administrator's organization-wide consent covers only listed permissions.

To change the Google secret:

1. Update the 1Password field `google-client-secret`.
2. From an up-to-date checkout on a new branch, run the seal command under [Secrets](#secrets). It rewrites every sealed file, including the lease key and owner password.
3. Keep only the new `google-client-secret` line in `infrastructure/production/secrets/control4-licenses-sealed.yaml`. Restore everything else the command rewrote (`git checkout -p`, or `git checkout -- <file>` for whole files), commit and merge.
4. Run `kubectl rollout restart deploy/control4-licenses`: the pod reads the secret only at start, and this change does not touch the pod template.

Before a provider is named in `CALENDAR_PROVIDERS`, plain HTTP must not serve the calendar sign-in. The Cloudflare redirect rule "Calendar HTTP to HTTPS" on the `andrew.codes` zone sends `http://drivers.andrew.codes/calendar` and `/calendar/*` to HTTPS with a 301. It is made by hand in Cloudflare, outside this repo, and covers only those paths. Do not turn on a zone-wide setting for it.

The service holds a sign-in in progress in memory and never writes it to `/data`, so the nightly backup of the volume holds none. A restart of the pod ends the sign-ins in progress, and the controller then asks for a new code.

## Secrets

`control4-licenses` is sealed from the 1Password item `control4-licenses`, as every other secret. The item's spare lease key stays out of the cluster. If the terminal loads an `OP_SERVICE_ACCOUNT_TOKEN` that cannot see the `home-ops` vault, run `unset OP_SERVICE_ACCOUNT_TOKEN` first.

```sh
OP_VAULT=home-ops yarn nx g @ha/secrets:seal production
```

The pod reads it only when it starts: `kubectl rollout restart deploy/control4-licenses`. It exits at once, naming the entry, when the lease key or the owner password is blank.

### Replacing the owner password

`scripts/bin/rotate-control4-owner-password.sh` writes a new random password into the item's `owner-password` field, seals it, and commits the sealed file with the pod's digest annotation. The password never reaches a command line, the output or a file. Run it from a checkout of this repository on a branch created from the latest `main`:

1. Create the branch from `main` and push it.
2. Run `git fetch origin && git checkout --detach origin/<branch> && ROTATE_BRANCH=<branch> scripts/bin/rotate-control4-owner-password.sh`. It refuses `main`, a tree with tracked changes and untracked files under `infrastructure/`. It pushes one commit that changes `control4-licenses-sealed.yaml` and the `checksum/owner-password` annotation in `deployment.yaml`.
3. Open a pull request from the branch and merge it. Flux applies the sealed secret and the changed annotation. The changed pod template makes the Deployment recreate the pod, which reads the new password on start. No manual restart is needed.
4. Check that the pod is Ready and started after the sealed secret was updated, and that `/v1/keys` is unchanged. Dealer links are not affected: they are stored as hashes of random tokens, not derived from the owner password.

If the command fails, follow its message. A refusal before the vault write changes nothing. Once the vault holds the new password, the tree is restored, and running the command again is safe. If it fails at the push, do not run it again: push the commit it made with `git push origin HEAD:refs/heads/<branch>`.

The end-to-end test is `scripts/tests/rotate-control4-owner-password.test.sh`. It needs kubeseal: without it the test is skipped, or fails when `CI` is nonempty, as it is in GitHub's checks.
