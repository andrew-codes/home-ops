# The firstmate VM on pve-next: Ubuntu 24.04 cloned from the shared cloud-image
# template, 32 host-type vCPUs, ballooned memory, a thin 1 TiB disk, UEFI on
# q35, the guest agent and a cloud-init user. Terraform only defines the VM.
# Everything that has to exist before it (the cloud-init snippet, the capacity
# checks, the template) is pve-prepare.yml's job, and everything inside the guest
# is ../deployment/deploy.yml's. The admin password is not a variable here on
# purpose: it never reaches Terraform or its state. See ../../README.md.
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
    key                         = "firstmate-vm/terraform.tfstate"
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

variable "pmPassword" {
  type      = string
  sensitive = true
  validation {
    condition     = length(var.pmPassword) > 0
    error_message = "Proxmox password is required."
  }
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
    condition     = length(var.vmId) > 0
    error_message = "Proxmox VM ID is required."
  }
}

variable "vmName" {
  type = string
  validation {
    condition     = length(var.vmName) > 0
    error_message = "VM name is required."
  }
}

variable "ip" {
  type = string
  validation {
    condition     = length(var.ip) > 0
    error_message = "Ip is required."
  }
}

variable "gateway" {
  type = string
  validation {
    condition     = length(var.gateway) > 0
    error_message = "Gateway is required."
  }
}

variable "nameserver" {
  type = string
  validation {
    condition     = length(var.nameserver) > 0
    error_message = "Nameserver is required."
  }
}

variable "adminUsername" {
  type = string
  validation {
    condition     = length(var.adminUsername) > 0
    error_message = "Admin username is required."
  }
}

variable "sshKey" {
  type = string
  validation {
    condition     = length(var.sshKey) > 0
    error_message = "Public SSH key is required."
  }
}

variable "diskStorage" {
  type = string
  validation {
    condition     = length(var.diskStorage) > 0
    error_message = "Disk storage is required."
  }
}

variable "snippetStorage" {
  type = string
  validation {
    condition     = length(var.snippetStorage) > 0
    error_message = "Snippet storage is required."
  }
}

variable "sourceTemplateId" {
  type = number
}

variable "cores" {
  type = number
  validation {
    condition     = var.cores >= 1
    error_message = "cores must be at least 1."
  }
}

variable "cpuUnits" {
  type = number
  validation {
    condition     = var.cpuUnits >= 1
    error_message = "cpuUnits must be at least 1."
  }
}

variable "diskGiB" {
  type = number
  validation {
    condition     = var.diskGiB >= 20
    error_message = "diskGiB must be at least 20."
  }
}

# Whether Proxmox already has the VM. scripts/plan-vm.ts works it out from the state and the plan.
variable "vmExists" {
  type = bool
}

variable "keyringCredentialFile" {
  type = string
  validation {
    condition     = length(var.keyringCredentialFile) > 0
    error_message = "Keyring credential file is required."
  }
}

variable "startupOrder" {
  type = number
}

variable "memoryMiB" {
  type = number
  validation {
    condition     = var.memoryMiB >= 2048
    error_message = "memoryMiB must be at least 2048."
  }
}

variable "balloonMiB" {
  type = number
  validation {
    condition     = var.balloonMiB >= 1 && var.balloonMiB <= var.memoryMiB
    error_message = "balloonMiB must be between 1 and memoryMiB."
  }
}

resource "proxmox_vm_qemu" "firstmate" {
  # QoL runtime settings
  define_connection_info = false
  agent_timeout          = 120
  # A setting that needs a restart stays pending until somebody reboots the VM in Proxmox:
  # the provider would otherwise restart it, and with it everything running inside. The
  # severity is a warning so that the apply which leaves it pending still succeeds.
  automatic_reboot          = false
  automatic_reboot_severity = "warning"
  vmid                      = var.vmId
  name                      = var.vmName
  target_node               = var.targetNode

  clone_id           = var.sourceTemplateId
  full_clone         = true
  agent              = 1
  start_at_node_boot = true
  description        = "Development VM that runs Infinitary: XFCE desktop, devtools. Managed by Terraform (resources/firstmate-vm)."
  tags               = "dev"

  cpu {
    type    = "host"
    sockets = 1
    cores   = var.cores
    units   = var.cpuUnits
  }

  # memory is the ceiling and balloon the floor Proxmox squeezes the VM to when
  # the host runs short, so the guest is "24 GiB" under pressure and larger when
  # there is room.
  memory  = var.memoryMiB
  balloon = var.balloonMiB

  # UEFI on q35. The template is SeaBIOS; Ubuntu's cloud image carries an EFI
  # system partition, so the clone boots either way.
  bios    = "ovmf"
  machine = "q35"
  efidisk {
    storage           = var.diskStorage
    efitype           = "4m"
    pre_enrolled_keys = true
  }

  # A resizable console for the Proxmox console path (the desktop's seat).
  vga {
    type = "virtio"
  }

  scsihw   = "virtio-scsi-pci"
  bootdisk = "scsi0"

  network {
    id     = 0
    model  = "virtio"
    bridge = "vmbr0"
  }

  # Primary scsi0 disk (thin, discard) and the cloud-init drive on ide2.
  disks {
    scsi {
      scsi0 {
        # A VM that exists keeps its disk, and resize-disk.yml grows it. Told to ignore the slot,
        # the provider sends Proxmox no setting for it, however large the disk is by the time the
        # plan is applied. With a disk block it acts on any difference by itself: it grows the disk
        # of a running VM without that play's checks, and for a planned size below the real one it
        # detaches the disk and boots an empty new one, which the plan shows as a plain update.
        ignore = var.vmExists ? true : null
        dynamic "disk" {
          for_each = var.vmExists ? [] : [var.diskGiB]
          content {
            size    = "${disk.value}G"
            storage = var.diskStorage
            discard = true
          }
        }
      }
    }
    ide {
      ide2 {
        cloudinit {
          storage = var.diskStorage
        }
      }
    }
  }

  # Hands the guest the keyring password from a file on this host (pve-prepare.yml writes
  # it first). Only the path is here, never the password. Only root@pam may set args.
  args = "-smbios type=11,path=${var.keyringCredentialFile}"

  # Cloud-init: the user-data snippet pve-prepare.yml wrote creates the admin
  # user (key only, passwordless sudo). The static address is set here.
  cicustom   = "user=${var.snippetStorage}:snippets/${var.vmName}-user.yaml"
  ipconfig0  = "ip=${var.ip},gw=${var.gateway}"
  nameserver = var.nameserver
  ciuser     = var.adminUsername
  sshkeys    = var.sshKey

  # After k8s-main (order 3), which the VM does not depend on.
  startup_shutdown {
    order            = var.startupOrder
    startup_delay    = -1
    shutdown_timeout = -1
  }

  lifecycle {
    # The VM will hold the day-to-day work: a plan that wants to destroy or
    # replace it stops here. Remove this by hand, deliberately, to rebuild.
    prevent_destroy = true
  }
}
