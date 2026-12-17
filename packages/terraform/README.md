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
`OP_VAULT`), run `terraform init --upgrade` and give Terraform the key as `AWS_*`
variables:

| Field             | Holds                                                             |
| ----------------- | ----------------------------------------------------------------- |
| `bucket`          | The bucket's name                                                 |
| `s3-url`          | Its S3 endpoint, such as `https://s3.us-west-004.backblazeb2.com` |
| `key-id`          | The application key's id                                          |
| `application-key` | The application key, limited to this bucket, read and write       |

Things that are easy to get wrong:

- `-input=false` (passed through `TF_CLI_ARGS_init`): a clone with a leftover local `terraform.tfstate` would otherwise get
  a hidden question whether to copy it over the shared state, and yes would overwrite the good state. With it, `init`
  stops at once and changes nothing.
- `AWS_REQUEST_CHECKSUM_CALCULATION=when_required` is set for Terraform: without it every write to Backblaze fails with 501.
  `skip_s3_checksum` in the backend block alone is not enough.
- Backblaze gives no state locking. Only one person provisions at a time.
- Each plan is saved in a file of its own, and `applyPlan` applies the one it is handed. Another `plan` cannot replace a
  plan that was checked and not yet applied. The file holds passwords, so it is in a temporary folder that only you can
  open, and it goes when the run ends. After a run you stopped, `terraform-plan-*` stays in the system's temporary
  folder until you or the system clear it.
- Terraform gives no error for an empty or wrong place: it only plans to create. A script that must not write to the host
  for a guest that exists reads the state with `statePull` first and stops: `provision` of resources/k8s, windows-dev
  (also `finish-install`) and firstmate-vm, and `vm-plan` and `vm-apply` of resources/k8s.
- Do not import a lost state. For a cloned VM an import plans a replacement, and for a container Terraform follows the old
  container id and plans to replace the running one. For windows-dev, which is installed from an ISO, an import has not
  been tried.
- `nx run <project>:clean/provision` deletes the clone's local state files. Run it only once `statePull` shows that the
  bucket holds that VM, and never in a clone whose local state file is the only copy.
- The bucket's lifecycle rule must keep all versions. A bad write is then rolled back by restoring the previous version in
  the Backblaze web page.

## Copying existing states in

The states of the cluster VM, windows-dev and firstmate-vm were made before the backend existed. `copy-states.sh` copies
them into the bucket from the old clone and proves each copy by reading it back from the bucket:

```sh
bash ~/developer/repos/home-automation/packages/terraform/copy-states.sh
```

(An argument names the old clone's folder instead of `~/developer/repos/firstmate/projects/home-ops`.) It needs the
`terraform`, `op` and `jq` commands and the 1Password item `terraform-state`. It stops at the first failure, and:

- refuses to run from the old folder, and never changes or deletes anything there;
- refuses unless each `provision.tf` of the clone has the s3 backend, so a failed `git pull` cannot send the states to local
  files while it prints success;
- checks that each old state holds its guest (120144, 30000, 30100) before it pushes;
- stops when the bucket already holds a different state for a project, and skips a project already copied;
- moves the clone's own stale local state files to `.stale-terraform-states/` instead of deleting them;
- prints `same` for a project only after `terraform state pull` through the s3 backend returns what the old file holds.

It must print `same` three times. Then run the three read-only plans, `OP_VAULT=home-ops yarn nx run firstmate-vm:plan`,
`yarn nx run resource-k8s:vm-plan` and `yarn nx run windows-dev:plan`. None may say create, delete or replace.
Delete the old folder only after all three pass.

Until the copy is done, do not run `provision`, `finish-install`, `plan`, `vm-plan` or `vm-apply` of these projects: with
the key still empty, `plan` says create for a VM that exists, and the `provision` scripts of resources/k8s and windows-dev
stop at the prepare play only because they ask the host.
