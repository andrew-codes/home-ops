#!/usr/bin/env bash
# Validates the Terraform and applies it to a mocked provider, then has the real provider check the
# Proxmox certificate (packages/terraform/test-certificate.sh). No shared backend and no Proxmox.
set -euo pipefail
cd "$(dirname "$0")/../src/provision"
. ../../../../packages/test-leftovers/leftovers.sh
TF_DATA_DIR="$(mktemp -d "$TMPDIR/tmp.XXXXXXXX")"
export TF_DATA_DIR
terraform init -backend=false -input=false >/dev/null
terraform validate
terraform test "$@"

export TF_VAR_targetNode=node-b TF_VAR_vmId=30200 TF_VAR_vmName=stand-in TF_VAR_sourceTemplateId=30201
export TF_VAR_diskStorage=tank-vm TF_VAR_snippetStorage=local TF_VAR_ip=192.0.2.10/24 TF_VAR_gateway=192.0.2.1
export TF_VAR_nameserver=192.0.2.53 TF_VAR_adminUsername=dev TF_VAR_cores=6 TF_VAR_cpuUnits=40
export TF_VAR_memoryMiB=4096 TF_VAR_balloonMiB=2048 TF_VAR_diskGiB=300 TF_VAR_startupOrder=9
export TF_VAR_keyringCredentialFile=/var/lib/stand-in/keyring.smbios TF_VAR_vmExists=false
export TF_VAR_sshKey="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
# A shell of its own: this one already has a test run, and ends it itself.
bash ../../../../packages/terraform/test-certificate.sh ../..
