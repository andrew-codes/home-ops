#!/usr/bin/env bash
# The provider sends the Proxmox password only to a server whose certificate the computer trusts
# (packages/terraform/test-certificate.sh). The values are stand-ins that satisfy provision.tf.
set -euo pipefail
cd "$(dirname "$0")/.."
export TF_VAR_targetNode=node-b
export TF_VAR_vmId=30000
export TF_VAR_diskStorage=tank-vm
export TF_VAR_gpuMappingId=stand-in-gpu
export TF_VAR_gpuAudioMappingId=stand-in-gpu-audio
export TF_VAR_installMedia=false
exec bash ../../packages/terraform/test-certificate.sh .
