/**
 * Fixed facts about the windows-dev VM that Terraform, the prepare playbook and
 * the tests all need. None of them is a secret, and none changes per run.
 */

/** The Proxmox node the VM lives on, the name `nx run pve:deploy` gives the host. */
const nodeName = "pve-next"

/**
 * Proxmox guest id. Guest ids are unique on a host: the LXC containers take
 * 2<last octets of the IP> and the k8s-main VM 1<last octets>, so a fixed id
 * outside both ranges cannot collide with them.
 */
const vmId = "30000"

/** Storage for the system disk, the EFI disk and the TPM state (as k8s-main). */
const diskStorage = "local-lvm"

/**
 * Names of the two Proxmox PCI resource mappings, one per function of the
 * RTX 5080. pve-prepare.yml creates them from the card it finds on the host.
 */
const gpuMappingId = "rtx5080-gpu"
const gpuAudioMappingId = "rtx5080-audio"

/** The Proxmox API login. The root password is pve-next/password. */
const apiUsername = "root@pam"

export {
  apiUsername,
  diskStorage,
  gpuAudioMappingId,
  gpuMappingId,
  nodeName,
  vmId,
}
