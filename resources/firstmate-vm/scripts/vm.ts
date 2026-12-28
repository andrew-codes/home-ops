/**
 * Fixed facts about the firstmate VM that Terraform, the prepare playbook, the
 * scripts and the tests all need. None of them is a secret, and none changes
 * per run.
 */

/** The Proxmox node the VM lives on, the name `nx run pve:deploy` gives the host. */
const nodeName = "pve-next"

/** The VM's name in Proxmox and its hostname. */
const vmName = "firstmate"

/**
 * Proxmox guest id. Guest ids are unique on a host: the LXC containers take
 * 2<last octets of the IP>, the k8s-main VM 1<last octets> and windows-dev is
 * 30000, so 30100 cannot collide with any of them.
 */
const vmId = "30100"

/** Storage for the system disk, the EFI disk and cloud-init drive (as k8s-main). */
const diskStorage = "local-lvm"

/** Storage that holds the cloud-init snippet (as k8s-main). */
const snippetStorage = "local"

/** The Proxmox API login. The root password is pve-next/password. */
const apiUsername = "root@pam"

/** 32 vCPUs: every logical CPU pve-next reports, as the captain asked. */
const cores = 32

/**
 * Relative CPU weight (Proxmox default is 100). Under contention k8s-main and
 * windows-dev get twice firstmate's share; when the host is idle firstmate may
 * use all 32 threads.
 */
const cpuUnits = 50

/**
 * Maximum memory, MiB (48 GiB). It fit beside k8s-main at 24 GiB and windows-dev at
 * 32 GiB. With windows-dev at 48 GiB the guests' maximums are more than the host's
 * memory, so pve-prepare.yml stops (see the README's memory budget). 64 GiB does not fit.
 */
const memoryMiB = 49152

/** Balloon floor, MiB (24 GiB): what the VM is squeezed to under host pressure. */
const balloonMiB = 24576

/**
 * System disk, GiB, thin on `diskStorage`: the 1T of Proxmox. A new VM gets it from
 * provision. A VM that exists keeps the disk it has until `resize-disk` grows it.
 */
const diskGiB = 1024

/**
 * The file on the Proxmox host whose flock says that a run relies on the size of the VM's
 * disk or changes it. provision holds it from its plan to the end of its apply: the plan
 * carries the size, and the provider replaces a disk that has grown since with an empty one.
 */
const diskLockFile = "/run/firstmate-vm-disk.lock"

/** Boots after k8s-main, which starts at order 3. */
const startupOrder = 5

/**
 * Memory the host keeps for itself on top of what the guests are configured
 * with (Proxmox, QEMU overhead, host cache; about 6 GiB measured). pve-prepare
 * stops the run when the running guests plus this VM plus this do not fit.
 */
const hostReserveMiB = 8192

/** Free thin-pool space pve-prepare insists on, GiB, before it creates the VM. */
const poolReserveGiB = 150

/** Name of the cloud-init user-data snippet on `snippetStorage`. */
const snippetName = `${vmName}-user.yaml`

/**
 * The file on the Proxmox host that hands the VM its keyring password (pve-prepare.yml
 * writes it, the VM's args name it).
 */
const keyringCredentialFile = "/var/lib/firstmate-vm/keyring.smbios"

const reservedUsernames = ["root", "admin", "ubuntu"]

/**
 * The admin account comes from 1Password. It is written into the cloud-init
 * snippet, a sudoers rule and `useradd`, so it must be a plain lowercase Linux
 * name, and must not be one the image or a script already owns.
 */
const assertAdminUsername = (username: string): string => {
  const name = username.trim()
  if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(name)) {
    throw new Error(
      'Configuration value "firstmate-vm/username" must be a lowercase Linux user name (letters, digits, "_" and "-", starting with a letter or "_", at most 31 characters).',
    )
  }
  if (reservedUsernames.includes(name)) {
    throw new Error(
      `Configuration value "firstmate-vm/username" cannot be "${name}". Pick another account name.`,
    )
  }
  return name
}

/** An IPv4 address, four octets 0-255. `key` names the 1Password field in the error. */
const assertIpv4 = (ip: string, key = "firstmate-vm/ip"): string => {
  const value = ip.trim()
  const octets = value.split(".")
  const valid =
    octets.length === 4 &&
    octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) <= 255)
  if (!valid) {
    throw new Error(
      `Configuration value "${key}" must be an IPv4 address such as 10.2.0.150.`,
    )
  }
  return value
}

export {
  apiUsername,
  assertAdminUsername,
  assertIpv4,
  balloonMiB,
  cores,
  cpuUnits,
  diskGiB,
  diskLockFile,
  diskStorage,
  hostReserveMiB,
  keyringCredentialFile,
  memoryMiB,
  nodeName,
  poolReserveGiB,
  snippetName,
  snippetStorage,
  startupOrder,
  vmId,
  vmName,
}
