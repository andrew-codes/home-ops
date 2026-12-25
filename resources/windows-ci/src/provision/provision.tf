# The Windows CI VM on the second Proxmox node, whose one job is control4-drivers'
# Windows CI. Terraform only defines the VM. The cluster and storage checks and the
# answer disc are pve-prepare.yml's job; what runs inside Windows is
# ../deployment/deploy.yml's. See ../../README.md.
terraform {
  required_providers {
    proxmox = {
      source  = "telmate/proxmox"
      version = "3.0.2-rc10"
    }
  }

  # The shared Backblaze B2 state bucket, under this project's own key
  # (packages/terraform). The skip_* settings are for Backblaze, which is not AWS.
  backend "s3" {
    key                         = "windows-ci/terraform.tfstate"
    use_path_style              = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_s3_checksum            = true
  }
}

provider "proxmox" {
  pm_api_url  = var.pmApiUrl
  pm_user     = var.pmUsername
  pm_password = var.pmPassword
  # The password goes over this connection. The computer that runs Terraform has to
  # trust the Proxmox cluster's CA (resources/k8s-ci/README.md, "Trust the machines").
  pm_tls_insecure = false
  pm_log_enable   = false
}

variable "pmApiUrl" {
  type = string
}

variable "pmUsername" {
  type = string
}

variable "pmPassword" {
  type      = string
  sensitive = true
}

variable "targetNode" {
  type = string
}

variable "vmId" {
  type = number
}

variable "vmName" {
  type = string
}

variable "vlanTag" {
  type = number
  validation {
    condition     = var.vlanTag >= 2 && var.vlanTag <= 4094
    error_message = "The CI NIC must be tagged: vlanTag is between 2 and 4094."
  }
}

variable "diskStorage" {
  type        = string
  description = "Storage that holds the system disk, the EFI disk and the TPM state. It takes snapshots."
}

variable "cores" {
  type = number
}

variable "cpuUnits" {
  type = number
}

variable "memoryMiB" {
  type = number
}

variable "diskGiB" {
  type = number
}

# The three install media. pve-prepare.yml writes the volume ids to
# windows-ci.auto.tfvars.json next to this file, which Terraform reads by itself.
variable "windowsIso" {
  type    = string
  default = ""
}

variable "virtioIso" {
  type    = string
  default = ""
}

variable "unattendIso" {
  type    = string
  default = ""
}

# false once Windows is installed.
variable "installMedia" {
  type = bool
}

resource "proxmox_vm_qemu" "windows_ci" {
  define_connection_info = false
  skip_ipv6              = true
  vmid                   = var.vmId
  name                   = var.vmName
  target_node            = var.targetNode
  description            = "Windows 11 VM for control4-drivers' CI job. Managed by Terraform (resources/windows-ci)."
  tags                   = "ci;windows"

  # finish.yml restarts the VM for the settings that need it, so the provider never does.
  automatic_reboot          = false
  automatic_reboot_severity = "warning"

  # The VM runs only while somebody, or the service that resets it, starts it.
  start_at_node_boot = false
  # Never leave it unset: the live state would then plan as a change.
  power_state = "running"

  qemu_os = "win11"
  # On from the first start: wait-install.yml asks the agent whether the install is done,
  # and Proxmox refuses that call for a VM whose agent is off. define_connection_info
  # above keeps the apply from waiting for an agent that is not installed yet.
  agent = 1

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

  cpu {
    type    = "host"
    sockets = 1
    cores   = var.cores
    units   = var.cpuUnits
  }

  # Fixed: a job gets all of it, and the node's memory plan counts all of it.
  memory  = var.memoryMiB
  balloon = 0

  scsihw = "virtio-scsi-single"
  # scripts/provision.ts reads this from the state to tell whether Windows is installed.
  boot = var.installMedia ? "order=scsi0;sata0" : "order=scsi0"

  disks {
    scsi {
      scsi0 {
        disk {
          size       = "${var.diskGiB}G"
          storage    = var.diskStorage
          discard    = true
          emulatessd = true
          iothread   = true
        }
      }
    }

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

  # The CI network: a tagged VLAN that reaches the internet and nothing at home.
  network {
    id     = 0
    model  = "virtio"
    bridge = "vmbr0"
    tag    = var.vlanTag
  }

  vga {
    type = "std"
  }

  lifecycle {
    precondition {
      condition     = !var.installMedia || (var.windowsIso != "" && var.virtioIso != "" && var.unattendIso != "")
      error_message = "The install media volume ids are empty. Run pve-prepare.yml first: it writes them to windows-ci.auto.tfvars.json."
    }
  }
}
