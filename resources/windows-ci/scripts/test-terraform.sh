#!/usr/bin/env bash
# Validates the Terraform and plans it with a mocked provider. No shared backend and no
# Proxmox. That the provider sends nothing to a server it cannot verify is
# resources/k8s-ci's check, of the same provider and setting.
set -euo pipefail
cd "$(dirname "$0")/../src/provision"
TF_DATA_DIR="$(mktemp -d)"
export TF_DATA_DIR
trap 'rm -rf "$TF_DATA_DIR"' EXIT
terraform init -backend=false -input=false >/dev/null
terraform validate
terraform test "$@"
