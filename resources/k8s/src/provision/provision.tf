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
    key                         = "k8s/terraform.tfstate"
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
  pm_tls_insecure = var.pmTlsInsecure
  pm_log_enable   = false
}

# False for the job that checks from a phone (scripts/vm-plan-no-change.ts), which trusts the
# nodes' certificates first. The other runs do not check the certificate.
variable "pmTlsInsecure" {
  type    = bool
  default = true
}

variable "vmId" {
  type = string
  validation {
    condition     = length(var.vmId) > 0
    error_message = "Proxmox VM ID is required."
  }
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

variable "sshKey" {
  type = string
  validation {
    condition     = length(var.sshKey) > 0
    error_message = "Public SSH key is required."
  }
}

variable "hostname" {
  type = string
  validation {
    condition     = length(var.hostname) > 0
    error_message = "Hostname is required."
  }
}

variable "ip" {
  type = string
  validation {
    condition     = length(var.ip) > 0
    error_message = "Ip is required."
  }
}

variable "nameserver" {
  type = string
  validation {
    condition     = length(var.nameserver) > 0
    error_message = "Nameserver is required."
  }
}

variable "gateway" {
  type = string
  validation {
    condition     = length(var.gateway) > 0
    error_message = "Gateway is required."
  }
}

variable "targetNode" {
  type = string
  validation {
    condition     = length(var.targetNode) > 0
    error_message = "Proxmox target node is required."
  }
}

variable "sourceTemplateId" {
  type = number
}

locals {
  # The MAC of the storage NIC is read from the Ansible vars file, so Terraform and the guest's
  # netplan share one value, and a rebuilt VM gets the same NIC back.
  storage_mac = yamldecode(file("${path.module}/../deployment/vars/storage-network.yml")).storage_nic_mac
}

resource "proxmox_vm_qemu" "k8s-main-node" {
  # QoL runtime settings
  define_connection_info = false
  agent_timeout          = 60
  vmid                   = var.vmId
  name                   = var.hostname
  target_node            = var.targetNode

  clone_id           = var.sourceTemplateId
  full_clone         = true
  agent              = 1
  start_at_node_boot = true
  description        = "Kubernetes control plane and worker. Managed by Terraform (resources/k8s)."
  tags               = "k8s"

  cpu {
    # x86-64-v3 is a CPU model both nodes have, so the live move can run. The running VM gets it
    # only from move-node.yml's restart mode. Until that has run, a plan changes it on the running
    # VM, and provision refuses such a plan (scripts/provision.ts) before it writes anything.
    type    = "x86-64-v3"
    sockets = 1
    cores   = 16
  }
  memory = 24576
  # The minimum memory the live VM has. Without it the provider sends 0, which turns
  # ballooning off, and Proxmox cannot do that to a running VM.
  balloon = 16384

  scsihw = "virtio-scsi-pci"

  # A change that needs a restart fails the apply instead: this VM is the whole cluster.
  # Cloud-init values are refused before anything is sent; another setting Proxmox cannot
  # change on a running VM stays pending there.
  automatic_reboot = false

  # Never ignore it: the provider would then ask for the power state it last read, so a plan
  # made while the VM was stopped would shut a running VM down, which automatic_reboot does
  # not prevent. Never leave it unset either: the live state then plans as a change.
  vm_state = "running"

  network {
    id     = 0
    model  = "virtio"
    bridge = "vmbr0"
  }

  # The storage network to the NAS (VLAN 20, 192.168.20.0/29): a second NIC on vmbr1, the
  # bridge over pve-next's spare port (apps/pve), which UniFi puts into VLAN 20 (apps/unifi).
  # No ipconfig1: the guest addresses it itself (tasks/storage-network.yml), with no gateway,
  # so the default route stays on the first NIC. `nx run resource-k8s:vm-plan` shows the
  # change and refuses anything that is not this NIC; `vm-apply` applies it.
  network {
    id      = 1
    model   = "virtio"
    bridge  = "vmbr1"
    macaddr = local.storage_mac
  }

  # Define disks in a single block: primary scsi0 disk + cloud-init drive on ide2
  disks {
    scsi {
      scsi0 {
        disk {
          size    = "320G"
          storage = "local-lvm"
          discard = true
        }
      }
    }
    ide {
      ide2 {
        cloudinit {
          storage = "local-lvm"
        }
      }
    }
  }

  # Cloud-Init
  cicustom   = "user=local:snippets/${var.hostname}-user.yaml"
  ipconfig0  = "ip=${var.ip},gw=${var.gateway}"
  nameserver = var.nameserver
  ciuser     = "ubuntu"
  sshkeys    = var.sshKey

  startup_shutdown {
    order            = 3
    startup_delay    = -1
    shutdown_timeout = -1
  }

  # q35 is kept from the original definition; the VM has no passthrough devices.
  machine = "q35"

  # Cloud-Init seeds the key list when the VM is created. Editing the list in 1Password
  # must not show up as an in-place change of the live VM: vm-plan and vm-apply refuse
  # every change except the storage NIC.
  lifecycle {
    # This VM is the whole cluster. Importing it or a changed ID plans a replacement; that plan now
    # fails instead of destroying the VM. clone_id and full_clone only matter when the VM is created,
    # and the provider plans a replacement for a changed clone_id, so a changed template ID (the node's
    # own template, vmTemplateId) must not reach the running VM's plan.
    prevent_destroy = true
    ignore_changes  = [sshkeys, clone_id, full_clone]
  }
}
