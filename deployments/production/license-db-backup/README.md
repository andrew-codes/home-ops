# License database backup

A nightly copy of the license service's Cloudflare D1 database (`control4-licenses`) outside Cloudflare. D1 can
itself go back to any minute of the last 30 days, but that history lives in the same Cloudflare account as the
database.

## What runs

The CronJob `license-db-backup` runs [`backup.mjs`](backup.mjs) at 08:00 UTC (3 AM at home, 4 AM in summer). Each run:

1. Counts the rows of every table of the live database.
2. Exports the database twice through Cloudflare's D1 export API: the schema alone (`schema.sql`), then the rows alone
   (`data.sql`). A single export of both does not restore: a table is written before a table it refers to exists.
3. Counts again, restores both files into an empty SQLite database, and compares. Every table must be there, with a row
   count between the two live counts.
4. Keeps the two files in a folder named for the run's UTC time, under `license-service/` in the share that holds the
   Home Assistant backups, which the TrueNAS Backblaze cloud sync uploads. It keeps the newest 30.

A run that fails at any step keeps nothing and removes nothing. It does not retry, because an export blocks other
requests to the database while it runs.

`LicenseDatabaseBackupStale` and `LicenseDatabaseBackupMissing` fire when no run has succeeded for 26 hours, see
[Nightly backups](../../base/alerting/README.md#nightly-backups).

## What the copy holds

Account email addresses and the hashes of secrets. It does not hold the lease signing key, or the packages, which are
on GitHub Releases. The folders are readable by their owner only. Do not attach a copy to a ticket or paste a line of
it anywhere. The job's log names tables and row counts, never a row.

## Token

The job signs in with a Cloudflare API token that holds D1 Edit only, the permission Cloudflare requires for an export.
It can therefore also change license records. The token is kept in Infinitary Secrets as `cloudflare-d1-export-token`,
not in 1Password, and sealed as the Secret `license-db-backup`
([sealing](../../../tools/nx-secrets-generators/README.md#sealing-secrets)). From a checkout, with the token in
`CLOUDFLARE_D1_EXPORT_TOKEN`:

```sh
yarn nx g @ha/secrets:seal production --secret=license-db-backup
```

To replace the token, roll it in the Cloudflare dashboard, keep the new value in Infinitary Secrets, seal it and merge.

## Restore

Restore into an empty database, the schema first. Take one run's folder from the share or from Backblaze.

```sh
yarn wrangler d1 execute <empty database> --remote --file schema.sql
yarn wrangler d1 execute <empty database> --remote --file data.sql
```

Run these from `packages/license-service` in the control4-drivers repository, then point its `database_id` at the
restored database. To check a copy without Cloudflare, use the same two commands with `--local`.

## Checks

`yarn nx test license-db-backup` runs the script against a stand-in for Cloudflare's API with export files that
`wrangler` made from the license service's own migrations.
