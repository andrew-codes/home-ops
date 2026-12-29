# The windows-dev VM on pve-next: Windows 11, 32 host-type cores, 48 GiB of memory,
# a 400 GiB SSD-emulated disk and the RTX 5080 passed through. Terraform only
# defines the VM. Everything that has to exist before it starts (the autounattend
# ISO, the PCI resource mappings, the check that the ISOs are on nas-iso) is done by
# pve-prepare.yml first, and what runs inside Windows afterwards by
# ../deployment/deploy.yml. See ../../README.md.
terraform {
  required_providers {
    proxmox = {
      source  = "telmate/proxmox"
      version = "3.0.2-rc10"
    }
  }

  # The state lives in one private Backblaze B2 bucket shared by every clone and every
  # project, each under its own key. The bucket and the credentials are not here: the
  # scripts pass them to init and through AWS_* variables (packages/terraform).
  # The skip_* settings are for Backblaze, which is not AWS.
  backend "s3" {
    key                         = "windows-dev/terraform.tfstate"
    use_path_style              = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_s3_checksum            = true
  }
}

provider "proxmox" {
  pm_api_url      = var.pmApiUrl
  pm_user         = var.pmUsername
  pm_password     = var.pmPassword
  # The login sends the administrator password, so no run may skip the certificate. The computer
  # must trust it: resources/k8s/README.md, "The Proxmox certificate".
  pm_tls_insecure = false
  pm_log_enable   = false
}

variable "pmApiUrl" {
  type = string
  validation {
    condition     = startswith(var.pmApiUrl, "https://")
    error_message = "The Proxmox API URL must start with https://. Over http the password would go to a server nobody checked."
  }
}

variable "pmUsername" {
  type = string
  validation {
    condition     = length(var.pmUsername) > 0
    error_message = "Proxmox username is required."
  }
}

variable "pmPassword" {
  type      = string
  sensitive = true
  validation {
    condition     = length(var.pmPassword) > 0
    error_message = "Proxmox password is required."
  }
}

variable "targetNode" {
  type = string
  validation {
    condition     = length(var.targetNode) > 0
    error_message = "Proxmox target node is required."
  }
}

variable "vmId" {
  type = string
  validation {
    condition     = can(regex("^[0-9]+$", var.vmId))
    error_message = "Proxmox VM ID must be a number."
  }
}

variable "diskStorage" {
  type        = string
  description = "Storage that holds the system disk, the EFI disk and the TPM state."
}

variable "gpuMappingId" {
  type        = string
  description = "Proxmox PCI resource mapping of the RTX 5080 graphics function, made by pve-prepare.yml."
}

variable "gpuAudioMappingId" {
  type        = string
  description = "Proxmox PCI resource mapping of the RTX 5080 audio function, made by pve-prepare.yml."
}

# The three install media. The volume ids are found by pve-prepare.yml, which
# writes them to windows-dev.auto.tfvars.json next to this file (Terraform loads
# *.auto.tfvars.json by itself), so a new virtio-win release needs no edit here.
variable "windowsIso" {
  type        = string
  default     = ""
  description = "Volume id of the Windows 11 ISO on nas-iso, as storage:iso/file.iso."
}

variable "virtioIso" {
  type        = string
  default     = ""
  description = "Volume id of the virtio-win ISO on nas-iso, as storage:iso/file.iso."
}

variable "unattendIso" {
  type        = string
  default     = ""
  description = "Volume id of the autounattend ISO pve-prepare.yml builds."
}

# false once Windows is installed: the three ISOs are detached at the next reboot in
# Proxmox, so the VM stops offering to boot the installer and the password-bearing
# unattend ISO is no longer attached to anything.
variable "installMedia" {
  type    = bool
  default = true
}

resource "proxmox_vm_qemu" "windows_dev" {
  # QoL runtime settings.
  define_connection_info = false
  skip_ipv6              = true
  vmid                   = var.vmId
  name                   = "windows-dev"
  target_node            = var.targetNode
  description            = "Windows 11 development VM with the RTX 5080 passed through. Managed by Terraform (resources/windows-dev)."
  tags                   = "windows"

  # A setting that needs a restart stays pending until somebody reboots the VM in Proxmox:
  # the provider would otherwise restart it, and with it everything running inside. The
  # severity is a warning because finish-install deletes the autounattend ISO, which holds
  # the Windows password, only after an apply that succeeded.
  automatic_reboot          = false
  automatic_reboot_severity = "warning"

  qemu_os = "win11"

  # The guest agent only answers once Windows is installed and the virtio guest
  # tools are in (the autounattend first-logon script installs them). While the
  # install media is attached the agent stays off, so this apply does not wait
  # for an address that cannot arrive; the reboot that detaches the media turns it on.
  agent = var.installMedia ? 0 : 1

  # Windows 11 wants UEFI and a TPM 2.0. Both are real devices here (OVMF and a
  # swtpm state disk), so setup runs with no bypass.
  machine = "q35"
  bios    = "ovmf"

  efidisk {
    storage           = var.diskStorage
    efitype           = "4m"
    pre_enrolled_keys = true
  }

  tpm_state {
    storage = var.diskStorage
    version = "v2.0"
  }

  # type host passes the host CPU's virtualization extensions (vmx or svm) to the guest,
  # which is all the VM needs for nested virtualization: Hyper-V runs inside it (deploy.yml)
  # as long as the KVM module on pve-next has nested on. pve-prepare.yml checks that.
  # 32 cores is every thread pve-next has, the most Proxmox lets one VM take. Other guests
  # share those threads, so a busy windows-dev slows them down rather than failing.
  cpu {
    type    = "host"
    sockets = 1
    cores   = 32
  }
  # 48 GiB is the real ceiling. balloon is the 24 GiB floor Proxmox would balloon down to,
  # but the RTX 5080 is passed through (VFIO), which pins all guest memory and makes QEMU
  # refuse balloon requests (ram_block_discard_disable), so the guest keeps all 48 GiB.
  # The floor is set only so the configuration says what was asked for. See ../../README.md.
  memory  = 49152
  balloon = 24576

  # virtio-scsi-single gives the disk its own I/O thread.
  scsihw = "virtio-scsi-single"

  # The empty system disk is first, so the installer ISO only boots on the first
  # start; after Windows is installed the disk wins and the ISO is ignored. The ISO's
  # "Press any key to boot from CD or DVD" prompt is answered by press-boot-key.yml.
  boot = var.installMedia ? "order=scsi0;sata0" : "order=scsi0"

  disks {
    scsi {
      scsi0 {
        disk {
          size       = "400G"
          storage    = var.diskStorage
          discard    = true
          emulatessd = true
          iothread   = true
        }
      }
    }

    # q35 is AHCI based, so the ISOs go on SATA, which has room for all three.
    # Windows setup reads SATA CD drives with its built-in AHCI driver.
    dynamic "sata" {
      for_each = var.installMedia ? [1] : []
      content {
        sata0 {
          cdrom {
            iso = var.windowsIso
          }
        }
        sata1 {
          cdrom {
            iso = var.virtioIso
          }
        }
        sata2 {
          cdrom {
            iso = var.unattendIso
          }
        }
      }
    }
  }

  network {
    id     = 0
    model  = "virtio"
    bridge = "vmbr0"
  }

  # The emulated display stays, and the card is not the primary GPU (x-vga off),
  # so the Proxmox console works for the install and the card shows up as a second
  # display adapter once its driver is in.
  vga {
    type = "std"
  }

  # Two mappings, one per PCI function, so each is checked on its own for IOMMU
  # group and vfio binding. pcie = true puts them on the q35 PCIe root ports.
  pcis {
    pci0 {
      mapping {
        mapping_id  = var.gpuMappingId
        pcie        = true
        primary_gpu = false
        rombar      = true
      }
    }
    pci1 {
      mapping {
        mapping_id  = var.gpuAudioMappingId
        pcie        = true
        primary_gpu = false
        rombar      = true
      }
    }
  }

  lifecycle {
    # 400 GiB of someone's work: a plan that wants to destroy it stops here.
    prevent_destroy = true

    precondition {
      condition     = !var.installMedia || (var.windowsIso != "" && var.virtioIso != "" && var.unattendIso != "")
      error_message = "The install media volume ids are empty. Run pve-prepare.yml first: it writes them to windows-dev.auto.tfvars.json."
    }
  }
}
