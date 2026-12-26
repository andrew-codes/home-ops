#!/usr/bin/env bash
# Validates the Terraform and plans it with a mocked provider. No shared backend and no
# Proxmox. That the provider sends nothing to a server it cannot verify is
# resources/k8s-ci's check, of the same provider and setting.
set -euo pipefail
cd "$(dirname "$0")/../src/provision"
. ../../../../packages/test-leftovers/leftovers.sh
TF_DATA_DIR="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
export TF_DATA_DIR
terraform init -backend=false -input=false >/dev/null
terraform validate
terraform test "$@"
