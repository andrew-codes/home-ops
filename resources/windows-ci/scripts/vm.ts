import {
  apiUsername,
  assertDiskStorage as assertStorageName,
  clusterNodeName,
  hostReserveMiB,
} from "../../k8s-ci/scripts/vm"

/** The one VM this project owns, on the second Proxmox node. */
const vmName = "windows-ci"
const vmId = "30400"
const ownVm = { project: "windows-ci", vmId, vmName }

// The CI network (apps/unifi): no DHCP, and nothing on the router answers it, so
// the address is static and the resolvers are public.
const network = {
  vlanTag: 50,
  address: "192.168.50.20",
  prefixLength: 24,
  gateway: "192.168.50.1",
}
const nameservers = ["1.1.1.1", "8.8.8.8"]

const cores = 4
// Half of Proxmox's default weight of 100, so CI gives way to the other guests.
const cpuUnits = 50
const memoryMiB = 8192
const diskGiB = 80

/** The administrator deploy logs in as, with SSH keys only. Jobs never run as this account. */
const adminUsername = "ciadmin"

/** Clean snapshots are this prefix and a UTC time, so the newest sorts last. */
const snapshotPrefix = "clean-"

const cleanSnapshotName = (now: Date): string =>
  `${snapshotPrefix}${now.toISOString().replace(/\D/g, "").slice(0, 14)}`

/** The `--diskStorage` option: the second node's storage that holds the VM's disks. */
const assertDiskStorage = (value: unknown): string =>
  assertStorageName(value, "resource-windows-ci")

export {
  adminUsername,
  apiUsername,
  assertDiskStorage,
  cleanSnapshotName,
  clusterNodeName,
  cores,
  cpuUnits,
  diskGiB,
  hostReserveMiB,
  memoryMiB,
  nameservers,
  network,
  ownVm,
  snapshotPrefix,
  vmId,
  vmName,
}
