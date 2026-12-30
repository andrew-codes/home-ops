# nx-secrets-generators

This library was generated with [Nx](https://nx.dev).

## Sealing secrets

`OP_VAULT=home-ops yarn nx g @ha/secrets:seal production` reads the production fields listed in `packages/configuration-1password` from 1Password and rewrites the production sealed files. It never reads the runner App. `OP_VAULT=home-ops yarn nx g @ha/secrets:seal ci` reads only the runner App and writes its seal under `infrastructure/ci`. Each environment uses its own public certificate under `resources/sealed-secrets/keys`; see [Saving a cluster's certificate](#saving-a-clusters-certificate). Unknown environments are refused.

Any error stops either command, which then exits with an error. No file changes when it cannot read or use a field, seal a secret with kubeseal, or list a sealed file in its directory's `kustomization.yaml`, because Nx writes files only after all of that has worked. It cannot list a sealed file when that `kustomization.yaml` is missing, is not valid YAML or has no top-level `resources` list of file names written one per line. A production run without `--secret` writes the whole list in `infrastructure/production/secrets` itself, so there the file can be missing. Nx writes the files one at a time, so when it cannot write one of them, such as on a full disk, the ones before it have already changed. After any error, fix the cause and run the command again before you commit.

Add `--secret=<name>` to seal one Secret by its Kubernetes name, such as `--secret=control4-licenses`. The generator then reads only that Secret's fields, writes only its sealed file and leaves every other file as it is, apart from listing that sealed file in its directory's `kustomization.yaml` when it is not listed yet. It stops before reading anything when the name is empty or no field is sealed into a Secret of that name. Only an entry of that list counts as listed, not the file's name under another key. `scripts/bin/rotate-control4-owner-password.sh` seals this way.

A value that 1Password does not hold is read from an environment variable, listed in `ENVIRONMENT_SECRETS` in [`secrets-seal.ts`](src/generators/secrets-seal.ts). Today that is `license-db-backup`, the Cloudflare D1 Edit token of the [license database export](../../deployments/production/license-db-backup/README.md), in `CLOUDFLARE_D1_EXPORT_TOKEN`, and `license-db-backup-offsite`, the read-only Backblaze key of that export's off-site check, in `LICENSE_BACKUP_B2_KEY_ID` and `LICENSE_BACKUP_B2_APPLICATION_KEY`, and `docs-watch`, the Atlassian sign-in and owner account of the [docs watch job](../../deployments/production/docs-watch/README.md), in `DOCS_WATCH_ATLASSIAN_EMAIL`, `DOCS_WATCH_ATLASSIAN_TOKEN` and `DOCS_WATCH_OWNER_ACCOUNT_ID`. Naming a Secret without its variables fails. A run of every Secret without it leaves that sealed file as it is, so after the sealing key is replaced, seal it on its own with the variable set.

## Saving a cluster's certificate

`yarn nx run resource-sealed-secrets:provision --env=ci` reads the public certificate of the CI cluster and writes `resources/sealed-secrets/keys/ci.pub`. It uses the kubeconfig that `resource-k8s-ci:deploy` writes, and it does not read 1Password. `--env=production` does the same for the production cluster. Any other value or option is refused before anything is read. With `--env`, the `SEALED_SECRETS_*` variables that kubeseal reads have no effect.

Without `--env`, the command uses the environment that the 1Password item `env` names, so pass `OP_VAULT=home-ops` with it.

## Running unit tests

Run `yarn nx test nx-secrets-generators` to execute the unit tests via [Jest](https://jestjs.io).
