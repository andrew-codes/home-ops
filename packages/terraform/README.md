# @ha/terraform

Runs Terraform for the projects that provision a guest (resources/k8s, resources/windows-dev, resources/firstmate-vm,
apps/pihole, apps/tailscale).

## Where the states live

Every project keeps its state in one private Backblaze B2 bucket, through Terraform's built-in `s3` backend. Each
project's `provision.tf` names its own key:

| Project                  | Key                              |
| ------------------------ | -------------------------------- |
| `resources/k8s`          | `k8s/terraform.tfstate`          |
| `resources/windows-dev`  | `windows-dev/terraform.tfstate`  |
| `resources/firstmate-vm` | `firstmate-vm/terraform.tfstate` |
| `apps/pihole`            | `pihole/terraform.tfstate`       |
| `apps/tailscale`         | `tailscale/terraform.tfstate`    |

Every clone uses the same files. Deleting a clone, running the tests or running `clean/provision` cannot remove them.
`apply`, `plan`, `applyPlan` and `statePull` read the bucket from the 1Password item `terraform-state` (vault from
`OP_VAULT`), run `terraform init --upgrade -input=false -backend-config="bucket=..."` and give Terraform the key as `AWS_*`
variables:

| Field             | Holds                                                             |
| ----------------- | ----------------------------------------------------------------- |
| `bucket`          | The bucket's name                                                 |
| `s3-url`          | Its S3 endpoint, such as `https://s3.us-west-004.backblazeb2.com` |
| `key-id`          | The application key's id                                          |
| `application-key` | The application key, limited to this bucket, read and write       |

Things that are easy to get wrong:

- `-input=false`: a clone with a leftover local `terraform.tfstate` otherwise gets a hidden question whether to copy it
  over the shared state, and yes would overwrite the good state. With it, `init` stops at once and changes nothing. Run
  `nx run <project>:clean/provision` there.
- `AWS_REQUEST_CHECKSUM_CALCULATION=when_required` is set for Terraform: without it every write to Backblaze fails with 501.
  `skip_s3_checksum` in the backend block alone is not enough.
- Backblaze gives no state locking. Only one person provisions at a time.
- Terraform gives no error for an empty or wrong place: it only plans to create. A script that must not create a guest that
  exists reads the state with `statePull` first (`resources/k8s/scripts/state.ts`, `resources/firstmate-vm/scripts/state.ts`).
- Do not import a lost state: for a cloned VM an import plans a replacement, and for a container, Terraform follows the old
  container id and plans to replace the running one.

## Setting it up

1. In Backblaze, create a **private** bucket and keep its default lifecycle rule **Keep all versions**: the old versions
   are how a bad write is rolled back.
2. Create an application key limited to that bucket, with read and write access. Do not use the master key.
3. Save `bucket`, `s3-url`, `key-id` and `application-key` in the 1Password item `terraform-state` of the home-ops vault.

## Copying existing states in

`terraform state push` copies a state file into the bucket. It refuses to overwrite a state that is already there with a
different one. The merge card of the change that introduced the backend has the exact commands.
