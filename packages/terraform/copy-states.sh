#!/usr/bin/env bash
# Copies the Terraform states of the cluster VM, windows-dev and firstmate-vm from the old
# firstmate clone into the shared bucket, and proves each copy by reading it back from the
# bucket. It never changes the old clone: it only reads the three old state files. In the
# clone it runs from it moves leftover local states aside and removes Terraform's .terraform
# caches, nothing else.
#
#   bash packages/terraform/copy-states.sh [old-clone-folder]
#
# Run it from the clone that has the s3 backend (the script finds that clone by its own
# path, so there is no `cd` to fail), never from the old clone. The old folder defaults to
# ~/developer/repos/firstmate/projects/home-ops.
#
# It stops at the first failure and prints "same" for a project only after reading the
# state back from the bucket through a backend that init reported as s3.
set -euo pipefail

fail() { echo "STOP: $*" >&2; exit 1; }

# A service account token cannot read the home-ops vault the way the signed-in app can.
unset OP_SERVICE_ACCOUNT_TOKEN

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
old_arg="${1:-$HOME/developer/repos/firstmate/projects/home-ops}"
[ -d "$old_arg" ] || fail "the old folder $old_arg does not exist. Nothing was changed."
old="$(cd "$old_arg" && pwd -P)"
[ "$root" != "$old" ] || fail "this is the old folder. Run the copy from the clone that has the s3 backend. Nothing was changed."
git -C "$root" rev-parse --show-toplevel >/dev/null 2>&1 || fail "$root is not a git clone. Nothing was changed."

for tool in terraform op jq; do
  command -v "$tool" >/dev/null || fail "$tool is not installed. Nothing was changed."
done

# project folder, key in the bucket, the guest id its state must hold
projects=(
  "resources/k8s:k8s:120144"
  "resources/windows-dev:windows-dev:30000"
  "resources/firstmate-vm:firstmate-vm:30100"
)
all_projects=(resources/k8s resources/windows-dev resources/firstmate-vm apps/pihole apps/tailscale)

# Without the backend block (an old checkout, a failed pull) Terraform only warns and
# would copy into a local file while the bucket stays empty.
for entry in "${projects[@]}"; do
  IFS=: read -r dir key _ <<<"$entry"
  grep -q "key *= *\"$key/terraform.tfstate\"" "$root/$dir/src/provision/provision.tf" ||
    fail "$dir/src/provision/provision.tf has no s3 backend with key $key/terraform.tfstate. Pull main in $root first. Nothing was changed."
  [ -s "$old/$dir/src/provision/terraform.tfstate" ] || fail "$old/$dir/src/provision/terraform.tfstate is missing or empty. Nothing was changed."
done

item="op://${OP_VAULT:-home-ops}/terraform-state"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_ENDPOINT_URL_S3 AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_REGION
AWS_ACCESS_KEY_ID="$(op read "$item/key-id")"
AWS_SECRET_ACCESS_KEY="$(op read "$item/application-key")"
AWS_ENDPOINT_URL_S3="$(op read "$item/s3-url")"
bucket="$(op read "$item/bucket")"
AWS_REGION="$(printf %s "$AWS_ENDPOINT_URL_S3" | cut -d. -f2)"
case "$AWS_ENDPOINT_URL_S3" in https://*|http://*) ;; *) fail "terraform-state/s3-url must start with https://. Nothing was changed." ;; esac
[ -n "$bucket" ] && [ -n "$AWS_REGION" ] || fail "the terraform-state item has no bucket or no endpoint region. Nothing was changed."

# Leftover local states of this clone (the retired container's, for one) would make init ask
# whether to copy them over the shared state. They are moved aside, not deleted. Nothing in
# the old folder is touched.
stale="$root/.stale-terraform-states/$(date +%Y%m%d-%H%M%S)"
for dir in "${all_projects[@]}"; do
  for f in "$root/$dir"/src/provision/terraform.tfstate*; do
    [ -e "$f" ] || continue
    mkdir -p "$stale/$dir"
    mv "$f" "$stale/$dir/"
    echo "moved $f to $stale/$dir/"
  done
  # Caches of the old local backend; init makes them again.
  rm -rf "$root/$dir/.terraform" "$root/$dir/src/provision/.terraform"
done

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

for entry in "${projects[@]}"; do
  IFS=: read -r dir key guest <<<"$entry"
  src="$old/$dir/src/provision/terraform.tfstate"
  chdir="$root/$dir/src/provision"
  export TF_DATA_DIR="$scratch/$key"
  before="$(sha256sum "$src" | cut -d' ' -f1)"

  jq -e --arg g "$guest" '[.resources[].instances[].attributes.id | select(endswith("/" + $g))] | length > 0' "$src" >/dev/null ||
    fail "$src does not hold guest $guest. Nothing was copied for $dir."

  terraform -chdir="$chdir" init -input=false -backend-config="bucket=$bucket" >/dev/null ||
    fail "terraform init failed for $dir. Nothing was copied for it."
  [ "$(jq -r .backend.type "$TF_DATA_DIR/terraform.tfstate")" = s3 ] ||
    fail "init did not select the s3 backend for $dir. Nothing was copied for it."

  shape() { jq -S '[.resources,.outputs]'; }
  existing="$(terraform -chdir="$chdir" state pull | jq -S '[(.resources // []),.outputs]')" || fail "reading the bucket failed for $dir."
  if [ "$existing" = "$(shape <"$src")" ]; then
    echo "$dir already copied"
  elif [ "$(jq '.[0] | length' <<<"$existing")" != 0 ]; then
    fail "the bucket already holds a different state for $dir. Nothing was pushed for it."
  else
    terraform -chdir="$chdir" state push "$src" || fail "state push failed for $dir."
  fi

  # Terraform gives the copy a new lineage, so compare what the state holds, not the file.
  [ "$(terraform -chdir="$chdir" state pull | shape)" = "$(shape <"$src")" ] ||
    fail "$dir: the state read back from the bucket is DIFFERENT. Stop here."
  [ "$(sha256sum "$src" | cut -d' ' -f1)" = "$before" ] || fail "$src changed."
  echo "$dir same: $(terraform -chdir="$chdir" state pull | jq -r '.resources[].instances[].attributes.id')"
done
echo "All three states are in the bucket and read back the same. The old files were not changed."
