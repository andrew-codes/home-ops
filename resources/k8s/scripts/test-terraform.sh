#!/usr/bin/env bash
# The provider sends the Proxmox password only to a server whose certificate the computer trusts
# (packages/terraform/test-certificate.sh). The values are stand-ins that satisfy provision.tf.
set -euo pipefail
cd "$(dirname "$0")/.."
export TF_VAR_vmId=120144
export TF_VAR_hostname=k8s-main
export TF_VAR_ip=192.0.2.10/24
export TF_VAR_gateway=192.0.2.1
export TF_VAR_sshKey="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
export TF_VAR_nameserver=192.0.2.1
export TF_VAR_targetNode=node-b
export TF_VAR_sourceTemplateId=9001
exec bash ../../packages/terraform/test-certificate.sh . deployment/vars/storage-network.yml
