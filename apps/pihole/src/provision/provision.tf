terraform {
  # `removed` blocks, below, need 1.7.
  required_version = ">= 1.7"
  required_providers {
    proxmox = {
      source  = "telmate/proxmox"
      version = "3.0.2-rc10"
    }
  }
}

provider "proxmox" {
  pm_api_url      = var.pmApiUrl
  pm_user         = var.pmUsername
  pm_password     = var.pmPassword
  pm_tls_insecure = true
  pm_log_enable   = false
}

variable "pmApiUrl" {
  type = string
  validation {
    condition     = length(var.pmApiUrl) > 0
    error_message = "Proxmox API URL is required."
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
  type = string
  validation {
    condition     = length(var.pmPassword) > 0
    error_message = "Proxmox password is required."
  }
}

variable "hostname" {
  type = string
  validation {
    condition     = length(var.hostname) > 0
    error_message = "Name is required."
  }
}

variable "sshKey" {
  type = string
  validation {
    condition     = length(var.sshKey) > 0
    error_message = "Public SSH key is required."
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

variable "vmId" {
  type = string
  validation {
    condition     = length(var.vmId) > 0
    error_message = "Nameserver is required."
  }
}

resource "proxmox_lxc" "pihole1" {
  vmid         = var.vmId
  count        = 1
  hostname     = var.hostname
  target_node  = "pve-next"
  ostemplate   = "nas-iso:vztmpl/ubuntu-24.04-standard_24.04-2_amd64.tar.zst"
  unprivileged = true
  start        = false
  onboot       = true
  cores        = 3
  memory       = 4096
  swap         = 1024
  nameserver   = var.nameserver
  startup      = "order=1"

  rootfs {
    storage = "local-lvm"
    size    = "10G"
  }

  ssh_public_keys = <<-EOT
    ${var.sshKey}
  EOT

  network {
    name     = "eth0"
    bridge   = "vmbr0"
    ip       = var.ip
    ip6      = "auto"
    gw       = var.gateway
    firewall = false
  }
}
# Pi-hole 2 now runs on TrueNAS (apps/truenas src/containers, driven by
# scripts/provision.ts), not on pve-next. This block only drops the old Proxmox
# container from Terraform's state: `destroy = false` means Terraform never
# stops or deletes it, so the old Pi-hole 2 container stays on pve-next,
# stopped, as the rollback. Delete it by hand in Proxmox once Pi-hole 2 on
# TrueNAS has proven itself. Without this block, removing the resource would
# make the next apply destroy that container.
removed {
  from = proxmox_lxc.pihole2

  lifecycle {
    destroy = false
  }
}
