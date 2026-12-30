#!/usr/bin/env bash
# The provider sends the Proxmox password only to a server whose certificate the computer trusts
# (packages/terraform/test-certificate.sh). The values are stand-ins that satisfy provision.tf.
set -euo pipefail
cd "$(dirname "$0")/.."
export TF_VAR_enabled=true
export TF_VAR_targetNode=node-b
export TF_VAR_vmId=30300
export TF_VAR_vmName=stand-in
export TF_VAR_sourceTemplateId=9001
export TF_VAR_ip=192.0.2.10/24
export TF_VAR_gateway=192.0.2.1
export TF_VAR_sshKey="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
export TF_VAR_nameserver=192.0.2.53
export TF_VAR_adminUsername=operator
export TF_VAR_cores=2
export TF_VAR_memoryMiB=2048
export TF_VAR_diskGiB=32
export TF_VAR_diskStorage=tank-vm
exec bash ../../packages/terraform/test-certificate.sh .
