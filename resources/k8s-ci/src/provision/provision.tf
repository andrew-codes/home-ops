# The CI VM on the new Proxmox node: Ubuntu 24.04 cloned from that node's template.
# Terraform only defines the VM. The cluster check, the snippet and the template are
# pve-prepare.yml's job, and everything inside the guest is ../deployment/deploy.yml's.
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
    key                         = "k8s-ci/terraform.tfstate"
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
  # The password goes over this connection. The machine that runs Terraform has to
  # trust the Proxmox cluster's CA (README.md, "Trust the machines").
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

variable "sourceTemplateId" {
  type = number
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
}

variable "snippetName" {
  type = string
}

variable "ip" {
  type = string
}

variable "gateway" {
  type = string
}

variable "vlanTag" {
  type = number
  validation {
    condition     = var.vlanTag >= 2 && var.vlanTag <= 4094
    error_message = "The CI NIC must be tagged: vlanTag is between 2 and 4094."
  }
}

variable "nameserver" {
  type = string
}

variable "sshKey" {
  type = string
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

variable "startupOrder" {
  type = number
}

resource "proxmox_vm_qemu" "k8s_ci" {
  define_connection_info = false
  agent_timeout          = 120
  # A change that needs a restart fails the apply instead of restarting the cluster.
  automatic_reboot = false
  # Never leave it unset: the live state would then plan as a change.
  power_state = "running"

  vmid        = var.vmId
  name        = var.vmName
  target_node = var.targetNode

  clone_id           = var.sourceTemplateId
  full_clone         = true
  agent              = 1
  start_at_node_boot = true
  description        = "Kubernetes for CI runners. Managed by Terraform (resources/k8s-ci)."
  tags               = "ci"

  cpu {
    type    = "host"
    sockets = 1
    cores   = var.cores
    units   = var.cpuUnits
  }

  # No ballooning: the kubelet schedules pods against all of it.
  memory  = var.memoryMiB
  balloon = 0

  scsihw  = "virtio-scsi-pci"
  machine = "q35"

  network {
    id     = 0
    model  = "virtio"
    bridge = "vmbr0"
    tag    = var.vlanTag
  }

  disks {
    scsi {
      scsi0 {
        disk {
          size    = "${var.diskGiB}G"
          storage = var.diskStorage
          discard = true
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

  cicustom   = "user=${var.snippetStorage}:snippets/${var.snippetName}"
  ipconfig0  = "ip=${var.ip},gw=${var.gateway}"
  nameserver = var.nameserver
  ciuser     = "root"
  sshkeys    = var.sshKey

  startup_shutdown {
    order            = var.startupOrder
    startup_delay    = -1
    shutdown_timeout = -1
  }

  lifecycle {
    # cloud-init installs keys only when the VM is created.
    ignore_changes = [sshkeys]
  }
}
