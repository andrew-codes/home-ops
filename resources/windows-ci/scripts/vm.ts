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

/** The label control4-drivers' workflow asks for when it runs on this VM. */
const runnerLabel = "control4-drivers-windows"
/** The repository the runner App's token is limited to. */
const repository = "andrew-codes/control4-drivers"

/** The VM's address and network, as the node filter and the probe name them. */
const ciNetwork = `${network.gateway.replace(/\d+$/, "0")}/${network.prefixLength}`

/** What the node's filter definition takes from here, for deploy-reset and for the check of it. */
const filterSettings = {
  vm_address: network.address,
  ci_network: ciNetwork,
  gateway: network.gateway,
  vlan_tag: network.vlanTag,
}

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
  ciNetwork,
  cleanSnapshotName,
  clusterNodeName,
  cores,
  cpuUnits,
  diskGiB,
  filterSettings,
  hostReserveMiB,
  memoryMiB,
  nameservers,
  network,
  ownVm,
  repository,
  runnerLabel,
  snapshotPrefix,
  vmId,
  vmName,
}
