# nx-secrets-generators

This library was generated with [Nx](https://nx.dev).

## Sealing secrets

`OP_VAULT=home-ops yarn nx g @ha/secrets:seal production` reads the production fields listed in `packages/configuration-1password` from 1Password and rewrites the production sealed files. It never reads the runner App. `OP_VAULT=home-ops yarn nx g @ha/secrets:seal ci` reads only the runner App and writes its seal under `infrastructure/ci`. Each environment uses its own public certificate under `resources/sealed-secrets/keys`; the CI certificate is added after the CI cluster creates its key. Both commands stop on a field they cannot read or use. Unknown environments are refused.

Add `--secret=<name>` to seal one Secret by its Kubernetes name, such as `--secret=control4-licenses`. The generator then reads only that Secret's fields, writes only its sealed file and leaves every other file as it is, apart from listing that sealed file in its directory's `kustomization.yaml` when it is not listed yet. It stops before reading anything when the name is empty or no field is sealed into a Secret of that name. It stops before writing anything when that directory has no `kustomization.yaml`, or the file is not valid YAML or has no top-level `resources` list of file names written one per line. Only an entry of that list counts as listed, not the file's name under another key. `scripts/bin/rotate-control4-owner-password.sh` seals this way.

## Running unit tests

Run `yarn nx test nx-secrets-generators` to execute the unit tests via [Jest](https://jestjs.io).
