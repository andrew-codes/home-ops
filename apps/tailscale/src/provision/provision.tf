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
    key                         = "tailscale/terraform.tfstate"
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

variable "vmId" {
  type = string
  validation {
    condition     = length(var.vmId) > 0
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

# Two resolvers, space-separated (Proxmox's format for the container's
# nameserver setting), so the exit node's DNS fails over between the Pi-holes.
# Applies only to a newly created container: this config cannot change the
# existing exit node (see apps/tailscale/README.md for the in-place pct commands).
variable "nameserver" {
  type = string
  validation {
    condition     = can(regex("^[0-9]{1,3}(\\.[0-9]{1,3}){3} [0-9]{1,3}(\\.[0-9]{1,3}){3}$", var.nameserver))
    error_message = "Nameserver must be two IPv4 addresses separated by one space, e.g. \"10.2.0.130 10.2.0.131\"."
  }
}

resource "proxmox_lxc" "tailscale" {
  vmid         = var.vmId
  count        = 1
  hostname     = var.hostname
  target_node  = "pve-next"
  ostemplate   = "nas-iso:vztmpl/ubuntu-24.04-standard_24.04-2_amd64.tar.zst"
  unprivileged = true
  start        = false
  onboot       = true
  cores        = 2
  memory       = 1024
  swap         = 1024
  startup      = "order=2"

  rootfs {
    storage = "local-lvm"
    size    = "10G"
  }

  ssh_public_keys = <<-EOT
    ${var.sshKey}
  EOT

  nameserver = var.nameserver
  network {
    name     = "eth0"
    bridge   = "vmbr0"
    ip       = var.ip
    ip6      = "auto"
    gw       = var.gateway
    firewall = false
  }
}
