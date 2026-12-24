# The values are stand-ins chosen to differ from any default, so each assertion shows
# that the variable reaches the VM. scripts/__tests__ pins the real sizes.
mock_provider "proxmox" {}

variables {
  pmApiUrl         = "https://pve.invalid:8006/api2/json"
  pmUsername       = "root@pam"
  pmPassword       = "stand-in"
  targetNode       = "node-b"
  vmId             = 30200
  vmName           = "k8s-ci"
  sourceTemplateId = 30201
  diskStorage      = "tank-vm"
  snippetStorage   = "local"
  snippetName      = "k8s-ci-user.yaml"
  ip               = "192.0.2.10/24"
  gateway          = "192.0.2.1"
  vlanTag          = 77
  nameserver       = "192.0.2.53"
  sshKey           = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ stand-in"
  cores            = 6
  cpuUnits         = 40
  memoryMiB        = 4096
  diskGiB          = 30
  startupOrder     = 9
}

run "vm" {
  command = plan

  assert {
    condition     = proxmox_vm_qemu.k8s_ci.target_node == "node-b" && proxmox_vm_qemu.k8s_ci.clone_id == 30201
    error_message = "The VM must be cloned from the given template on the given node."
  }
  assert {
    condition     = proxmox_vm_qemu.k8s_ci.cpu[0].cores == 6 && proxmox_vm_qemu.k8s_ci.cpu[0].units == 40
    error_message = "Cores and CPU weight must reach the VM."
  }
  assert {
    condition     = proxmox_vm_qemu.k8s_ci.memory == 4096 && proxmox_vm_qemu.k8s_ci.balloon == 0
    error_message = "Memory must be fixed."
  }
  assert {
    condition     = one(proxmox_vm_qemu.k8s_ci.network).bridge == "vmbr0" && one(proxmox_vm_qemu.k8s_ci.network).tag == 77
    error_message = "The one NIC must be tagged on vmbr0."
  }
  assert {
    condition     = proxmox_vm_qemu.k8s_ci.disks[0].scsi[0].scsi0[0].disk[0].storage == "tank-vm" && proxmox_vm_qemu.k8s_ci.disks[0].scsi[0].scsi0[0].disk[0].size == "30G"
    error_message = "The disk must be on the given storage at the given size."
  }
  assert {
    condition     = proxmox_vm_qemu.k8s_ci.ipconfig0 == "ip=192.0.2.10/24,gw=192.0.2.1" && proxmox_vm_qemu.k8s_ci.nameserver == "192.0.2.53"
    error_message = "The static address and resolvers must reach cloud-init."
  }
}

run "untagged_nic_is_refused" {
  command = plan
  variables {
    vlanTag = 0
  }
  expect_failures = [var.vlanTag]
}
