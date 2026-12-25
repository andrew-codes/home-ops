/**
 * Fixed facts about the CI VM that Terraform, the playbooks, the scripts and the
 * tests share. None of them is a secret.
 */

const vmName = "k8s-ci"

/** Guest ids are unique across the Proxmox cluster; windows-dev is 30000 and firstmate 30100. */
const vmId = "30200"

/** The Ubuntu 24.04 template on the CI node, apart from pve-next's own (proxmox/vm-template-id). */
const templateId = "30201"
const templateName = "ubuntu-2404-cloud-ci"

/** The Proxmox node that already is in the cluster, and serves its API. */
const clusterNodeName = "pve-next"

/**
 * The CI network, which apps/unifi builds: a routed VLAN of its own, without DHCP.
 * Both sides must hold the same values.
 */
const network = {
  vlanTag: 50,
  address: "192.168.50.10",
  prefixLength: 24,
  gateway: "192.168.50.1",
}

/** Public resolvers, so CI needs nothing from the router. */
const nameservers = "1.1.1.1 8.8.8.8"

const cores = 12
/** Half of Proxmox's default weight of 100, so other guests win when the node is busy. */
const cpuUnits = 50
const memoryMiB = 24576
const diskGiB = 100

/** Memory the node keeps for itself: Proxmox, QEMU overhead and host cache. */
const hostReserveMiB = 8192

/** After k8s-main (order 3). */
const startupOrder = 4

/** Storage for the cloud-init snippet. Every node has its own `local`. */
const snippetStorage = "local"
const snippetName = `${vmName}-user.yaml`

/** The Proxmox API login. The password is pve-next/password. */
const apiUsername = "root@pam"

const storagePattern = /^[A-Za-z][A-Za-z0-9._-]*$/

/**
 * The disk storage differs from node to node and has no default: a guess would put
 * the VM on whatever storage happens to carry that name.
 */
const assertDiskStorage = (
  value: unknown,
  project: string = "resource-k8s-ci",
): string => {
  if (typeof value !== "string" || !storagePattern.test(value)) {
    throw new Error(
      `Name the Proxmox storage for the VM's disk: yarn nx run ${project}:provision --diskStorage=<storage>. \`pvesm status\` on the node lists them.`,
    )
  }
  return value
}

export {
  apiUsername,
  assertDiskStorage,
  clusterNodeName,
  cores,
  cpuUnits,
  diskGiB,
  hostReserveMiB,
  memoryMiB,
  nameservers,
  network,
  snippetName,
  snippetStorage,
  startupOrder,
  templateId,
  templateName,
  vmId,
  vmName,
}
