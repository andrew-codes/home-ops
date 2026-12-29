# The ops runner's VM: a small Ubuntu clone that holds nothing but the runner
# service. Only the VM is defined here; ../deployment/deploy.yml installs the
# service. Disabled by default: with `enabled` false Terraform plans no resource.
terraform {
  required_providers {
    proxmox = {
      source  = "telmate/proxmox"
      version = "3.0.2-rc10"
    }
  }

  backend "s3" {
    key                         = "ops-runner/terraform.tfstate"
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

variable "enabled" {
  type    = bool
  default = false
}

variable "pmApiUrl" {
  type = string
  validation {
    condition     = startswith(var.pmApiUrl, "https://")
    error_message = "The Proxmox API URL must start with https://. Over http the password would go to a server nobody checked."
  }
}
variable "pmUsername" { type = string }
variable "pmPassword" {
  type      = string
  sensitive = true
}
variable "targetNode" { type = string }
variable "vmId" { type = string }
variable "vmName" { type = string }
variable "sourceTemplateId" { type = number }
variable "ip" { type = string }
variable "gateway" { type = string }
variable "nameserver" { type = string }
variable "adminUsername" { type = string }
variable "sshKey" { type = string }
variable "cores" { type = number }
variable "memoryMiB" { type = number }
variable "diskGiB" { type = number }
variable "diskStorage" { type = string }

resource "proxmox_vm_qemu" "ops_runner" {
  count = var.enabled ? 1 : 0

  define_connection_info = false
  automatic_reboot       = false
  vmid                   = var.vmId
  name                   = var.vmName
  target_node            = var.targetNode
  clone_id               = var.sourceTemplateId
  full_clone             = true
  # No guest agent: it would let the hypervisor's API run commands in the VM
  # that holds the token.
  agent              = 0
  start_at_node_boot = true
  description        = "Isolated runner for reviewed home-ops jobs. Managed by Terraform (resources/ops-runner)."

  cpu {
    type    = "host"
    sockets = 1
    cores   = var.cores
  }
  memory   = var.memoryMiB
  scsihw   = "virtio-scsi-pci"
  bootdisk = "scsi0"

  network {
    id     = 0
    model  = "virtio"
    bridge = "vmbr0"
  }

  disks {
    scsi {
      scsi0 {
        disk {
          size    = "${var.diskGiB}G"
          storage = var.diskStorage
          discard = true
          # A backup holds the token and the policy store, and restoring one
          # brings revoked grants back.
          backup = false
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

  ipconfig0  = "ip=${var.ip},gw=${var.gateway}"
  nameserver = var.nameserver
  ciuser     = var.adminUsername
  sshkeys    = var.sshKey
}
