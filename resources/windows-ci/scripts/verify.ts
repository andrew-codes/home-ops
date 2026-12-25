import { ensureCollection, runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { deploymentDir } from "./paths"
import { loadNode } from "./settings"
import { guestConnection } from "./snapshot"
import {
  cores,
  cpuUnits,
  diskGiB,
  memoryMiB,
  network,
  snapshotPrefix,
  vmId,
  vmName,
} from "./vm"

/**
 * Checks the VM's settings and clean snapshot on the node, and Windows itself when
 * the VM is running. Read-only: it starts, stops and rolls back nothing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { nodeName, nodeHost } = await loadNode(configurationApi)
  ensureCollection("ansible.windows")
  await runPlaybook(path.join(deploymentDir, "verify-node.yml"), [nodeHost], {
    pve_node: nodeName,
    vm_id: vmId,
    vm_name: vmName,
    cores,
    cpu_units: cpuUnits,
    memory_mib: memoryMiB,
    disk_gib: diskGiB,
    vlan_tag: network.vlanTag,
    snapshot_prefix: snapshotPrefix,
    guest_ip: network.address,
  })
  await runPlaybook(
    path.join(deploymentDir, "verify.yml"),
    [network.address],
    guestConnection,
  )
}

export default run
