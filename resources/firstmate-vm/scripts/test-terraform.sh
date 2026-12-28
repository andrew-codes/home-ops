#!/usr/bin/env bash
# Validates the Terraform and applies it to a mocked provider. No shared backend and no Proxmox.
set -euo pipefail
cd "$(dirname "$0")/../src/provision"
. ../../../../packages/test-leftovers/leftovers.sh
TF_DATA_DIR="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
export TF_DATA_DIR
terraform init -backend=false -input=false >/dev/null
terraform validate
terraform test "$@"
