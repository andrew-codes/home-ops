# Intent, from the request for the 1 TiB disk: provisioning gives a new VM the declared size, and
# run again it neither grows, shrinks nor replaces the disk of the VM that exists.
# The values are stand-ins; scripts/__tests__ pins the real ones.
mock_provider "proxmox" {}

variables {
  pmApiUrl              = "https://pve.invalid:8006/api2/json"
  pmUsername            = "root@pam"
  pmPassword            = "stand-in"
  targetNode            = "node-b"
  vmId                  = "30200"
  vmName                = "stand-in"
  sourceTemplateId      = 30201
  diskStorage           = "tank-vm"
  snippetStorage        = "local"
  ip                    = "192.0.2.10/24"
  gateway               = "192.0.2.1"
  nameserver            = "192.0.2.53"
  adminUsername         = "dev"
  sshKey                = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ stand-in"
  cores                 = 6
  cpuUnits              = 40
  memoryMiB             = 4096
  balloonMiB            = 2048
  diskGiB               = 300
  startupOrder          = 9
  keyringCredentialFile = "/var/lib/stand-in/keyring.smbios"
}

run "a_new_vm_gets_the_declared_size" {
  assert {
    condition     = proxmox_vm_qemu.firstmate.disks[0].scsi[0].scsi0[0].disk[0].size == "300G"
    error_message = "A new VM must get the declared disk size."
  }
}

run "a_larger_declared_size_leaves_the_disk_of_the_vm_that_exists" {
  variables {
    diskGiB   = 600
    memoryMiB = 8192
  }

  assert {
    condition     = proxmox_vm_qemu.firstmate.disks[0].scsi[0].scsi0[0].disk[0].size == "300G"
    error_message = "Provisioning must not grow the disk of a VM that exists."
  }
  assert {
    condition     = proxmox_vm_qemu.firstmate.memory == 8192
    error_message = "The other changes of the same run must still reach the VM."
  }
}

run "a_smaller_declared_size_leaves_the_disk_of_the_vm_that_exists" {
  variables {
    diskGiB = 100
  }

  assert {
    condition     = proxmox_vm_qemu.firstmate.disks[0].scsi[0].scsi0[0].disk[0].size == "300G"
    error_message = "Provisioning must not shrink or replace the disk of a VM that exists."
  }
}
