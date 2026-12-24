# nx-secrets-generators

This library was generated with [Nx](https://nx.dev).

## Sealing secrets

`OP_VAULT=home-ops yarn nx g @ha/secrets:seal production` reads every field listed in `packages/configuration-1password` from 1Password, reseals every Secret and rewrites every sealed file under `infrastructure/production`. It stops on a field it cannot read or use.

Add `--secret=<name>` to seal one Secret by its Kubernetes name, such as `--secret=control4-licenses`. The generator then reads only that Secret's fields, writes only its sealed file and leaves every other file as it is, apart from listing that sealed file in its directory's `kustomization.yaml` when it is not listed yet. It stops before reading anything when the name is empty or no field is sealed into a Secret of that name. It stops before writing anything when that directory has no `kustomization.yaml`, or the file is not valid YAML or has no top-level `resources` list of file names written one per line. Only an entry of that list counts as listed, not the file's name under another key. `scripts/bin/rotate-control4-owner-password.sh` seals this way.

## Running unit tests

Run `nx test nx-secrets-generators` to execute the unit tests via [Jest](https://jestjs.io).
