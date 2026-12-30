# License database backup

A nightly copy of the license service's Cloudflare D1 database (`control4-licenses`) outside Cloudflare. D1 can
itself go back to any minute of the last 7 days on the Free plan (30 on Paid), but that history lives in the same
Cloudflare account as the database.

## What runs

The CronJob `license-db-backup` runs [`backup.mjs`](backup.mjs) at 08:00 UTC (3 AM at home, 4 AM in summer). Each run:

1. Reads the schema and counts the rows of every table of the live database.
2. Exports the database twice through Cloudflare's D1 export API: the schema alone (`schema.sql`), then the rows alone
   (`data.sql`). A single export of both does not restore: a table is written before a table it refers to exists.
3. Counts again, restores both files into an empty SQLite database, and compares. Every table, index, view and
   trigger must be there with the live statement, and every table with the same row count before, in the copy and
   after.
4. Encrypts the two files and keeps them, with `SHA256SUMS`, in a folder named for the run's UTC time, on the
   backup's own [NAS share](#nas-folder-share-and-sync-task). It keeps the newest 30.

A night when a row count moves during the export keeps no copy, because a row written meanwhile could hide a lost one.
The last checked copy stays, and the next night tries again.

Until the check passes, the export waits in memory in the pod, so neither the share nor the cloud sync ever holds it
unchecked or unencrypted.

A run whose export or check fails keeps nothing and removes nothing. A run can also fail after it has kept its copy,
while removing an old one: the job fails and the new copy stays. No run is retried, because an export blocks other
requests to the database while it runs.

The CronJob `license-db-backup-check` runs `backup.mjs check` every hour. It mounts the share read-only, holds no
token and no key, and fails unless the newest folder is dated between the last nightly run and now, and its two files match
`SHA256SUMS`. A run is due two hours after its 08:00 UTC schedule, so a night without a copy, or a copy removed later,
fails the check even while the night before's is still on the share.

The CronJob `license-db-backup-offsite-check` runs `backup.mjs offsite` every hour. It lists the bucket and fails unless
the last nightly copy is there with its two files and `SHA256SUMS`. A copy is due in Backblaze eight hours after its
08:00 UTC schedule. It does not download or open the files. It signs in with a Backblaze application key that can only
read, in the backup bucket, under the name prefix `license-db/`, and fails on a key for another bucket or prefix, or one that can write or delete.

A run that is killed while it writes to the share can leave a hidden `.<UTC time>.partial` folder. It holds only
encrypted files of a copy that had passed its check, but not necessarily both, so never restore from it. The sync task
excludes these folders, and the next run removes them.

A finished Job of either check becomes due for removal, with its pod, a day after it finishes; its log stays in
VictoriaLogs. It can go sooner, because each check keeps only its newest successful and newest failed Job. A Job
created before its CronJob had this limit does not get it. The alerts read each CronJob's last successful time, which
stays.

`LicenseDatabaseBackupStale` and `LicenseDatabaseBackupMissing` judge the export, `LicenseDatabaseCopyUnverified`
and `LicenseDatabaseCopyCheckMissing` the copy on the share, and `LicenseDatabaseOffsiteUnverified` and
`LicenseDatabaseOffsiteCheckMissing` the copy in Backblaze, see
[Nightly backups](../../base/alerting/README.md#nightly-backups). Until the first export, both checks fail.

## NAS folder, share and sync task

The copies have their own dataset, an NFS share that only the Kubernetes node may use, and their own Backblaze sync
task, which uploads them into the bucket folder `license-db` at 06:00. [`apps/truenas`](../../../apps/truenas/README.md#license-database-backup)
says how to make them. They must exist before these jobs are deployed: without the share, the jobs cannot start.

## Before the service moves

The license service does not move to D1 until both of these have been seen:

1. A scheduled run of `license-db-backup` that succeeded in the cluster, and a `license-db-backup-check` that passed
   on its copy: the check's log names the same folder as the run's `Kept <UTC time>` line. When a check ran does not
   show which night's copy it read.
2. That run's `schema.sql.enc`, `data.sql.enc` and `SHA256SUMS` in the private Backblaze bucket after the cloud
   sync (`license-db-backup-offsite-check` names the folder it saw), and the two files opened with the key from 1Password and loaded as under Restore.

## What the copy holds

Account email addresses and the hashes of secrets. It does not hold the lease signing key, or the packages, which are
on GitHub Releases. The job's log names tables and row counts, never a row.

The NAS and its cloud sync can read the files on the share, so they are encrypted there: each with its own
AES-256-GCM key, wrapped with the RSA public key in [`public.pem`](public.pem). The private key is the document
`license-db-backup private key` in Andrew's private 1Password vault, and nowhere else. Without it no copy can be
opened. Do not attach a decrypted copy to a ticket or paste a line of it anywhere.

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

The off-site check signs in with its own Backblaze application key: read only, the backup bucket only, name prefix
`license-db/`. It is kept in Infinitary Secrets as `license-backup-b2-key-id` and `license-backup-b2-application-key`
and sealed as the Secret `license-db-backup-offsite`, with the two values in `LICENSE_BACKUP_B2_KEY_ID` and
`LICENSE_BACKUP_B2_APPLICATION_KEY`:

```sh
yarn nx g @ha/secrets:seal production --secret=license-db-backup-offsite
```

## Restore

Take one run's folder from the share or from Backblaze, and the private key from 1Password. With Node 26, from this
folder:

```sh
op document get "license-db-backup private key" --out-file <new key file>
PRIVATE_KEY_FILE=<key file> node backup.mjs decrypt <run folder> <new empty target>
```

Then restore into an empty database, the schema first, from `packages/license-service` in the control4-drivers
repository, and point its `database_id` at the restored database.

```sh
yarn wrangler d1 execute <empty database> --remote --file <target>/schema.sql
yarn wrangler d1 execute <empty database> --remote --file <target>/data.sql
```

To check a copy without Cloudflare, use the same two commands with `--local --persist-to <new empty folder>` in place
of `--remote`, so they do not load into the local database that development already uses. Afterwards delete that
folder, the decrypted files and the key file: all hold secrets in the clear.

## Checks

`yarn nx test license-db-backup` runs the script against a stand-in for Cloudflare's API with export files that
`wrangler` made from the license service's own migrations.
