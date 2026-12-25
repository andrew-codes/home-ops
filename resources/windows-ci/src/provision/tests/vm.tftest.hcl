# The values are stand-ins chosen to differ from any default, so each assertion shows
# that the variable reaches the VM. scripts/__tests__ pins the real sizes.
mock_provider "proxmox" {}

variables {
  pmApiUrl     = "https://pve.invalid:8006/api2/json"
  pmUsername   = "root@pam"
  pmPassword   = "stand-in"
  targetNode   = "node-b"
  vmId         = 30400
  vmName       = "windows-ci"
  vlanTag      = 77
  diskStorage  = "tank-vm"
  cores        = 6
  cpuUnits     = 40
  memoryMiB    = 4096
  diskGiB      = 30
  windowsIso   = "nas-iso:iso/Win11.iso"
  virtioIso    = "nas-iso:iso/virtio-win.iso"
  unattendIso  = "local:iso/windows-ci-autounattend.iso"
  installMedia = false
}

run "installed_vm" {
  command = plan

  assert {
    condition     = proxmox_vm_qemu.windows_ci.target_node == "node-b" && proxmox_vm_qemu.windows_ci.vmid == 30400
    error_message = "The VM must be on the given node under the given id."
  }
  assert {
    condition     = proxmox_vm_qemu.windows_ci.start_at_node_boot == false
    error_message = "The VM must not start with the node."
  }
  assert {
    condition     = proxmox_vm_qemu.windows_ci.cpu[0].cores == 6 && proxmox_vm_qemu.windows_ci.cpu[0].units == 40
    error_message = "Cores and CPU weight must reach the VM."
  }
  assert {
    condition     = proxmox_vm_qemu.windows_ci.memory == 4096 && proxmox_vm_qemu.windows_ci.balloon == 0
    error_message = "Memory must be fixed."
  }
  assert {
    condition     = length(proxmox_vm_qemu.windows_ci.network) == 1 && one(proxmox_vm_qemu.windows_ci.network).tag == 77
    error_message = "The one NIC must be tagged."
  }
  assert {
    condition     = proxmox_vm_qemu.windows_ci.disks[0].scsi[0].scsi0[0].disk[0].storage == "tank-vm" && proxmox_vm_qemu.windows_ci.disks[0].scsi[0].scsi0[0].disk[0].size == "30G"
    error_message = "The disk must be on the given storage at the given size."
  }
  assert {
    condition     = length(proxmox_vm_qemu.windows_ci.disks[0].sata) == 0 && proxmox_vm_qemu.windows_ci.agent == 1 && proxmox_vm_qemu.windows_ci.boot == "order=scsi0"
    error_message = "An installed VM has no install media and answers through the guest agent."
  }
}

run "installing_vm" {
  command = plan
  variables {
    installMedia = true
  }

  assert {
    condition = (
      proxmox_vm_qemu.windows_ci.disks[0].sata[0].sata0[0].cdrom[0].iso == "nas-iso:iso/Win11.iso" &&
      proxmox_vm_qemu.windows_ci.disks[0].sata[0].sata1[0].cdrom[0].iso == "nas-iso:iso/virtio-win.iso" &&
      proxmox_vm_qemu.windows_ci.disks[0].sata[0].sata2[0].cdrom[0].iso == "local:iso/windows-ci-autounattend.iso"
    )
    error_message = "The three install media must be attached."
  }
  assert {
    condition     = proxmox_vm_qemu.windows_ci.agent == 1 && proxmox_vm_qemu.windows_ci.boot == "order=scsi0;sata0"
    error_message = "The install is waited for through the guest agent, and the boot order marks it unfinished."
  }
}

run "missing_media_is_refused" {
  command = plan
  variables {
    installMedia = true
    unattendIso  = ""
  }
  expect_failures = [proxmox_vm_qemu.windows_ci]
}

run "untagged_nic_is_refused" {
  command = plan
  variables {
    vlanTag = 0
  }
  expect_failures = [var.vlanTag]
}
