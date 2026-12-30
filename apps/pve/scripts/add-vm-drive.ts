import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"

import { defaultNode, resolveNode } from "./node"
import { runStoragePlaybook } from "./storage-target"

/**
 * Gives the new drive fitted in a node of its own (PVE_NODE, such as pve-node-2) its storage for
 * VM disks. The storage is an entry both nodes of the cluster read, so a person runs this. It
 * reports first and writes only with PVE_VM_DRIVE=apply.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await resolveNode(configurationApi, process.env)
  if (node.item === defaultNode) {
    throw new Error(
      "add-vm-drive acts on a node other than pve-next. Set PVE_NODE to its item, such as pve-node-2.",
    )
  }
  logger.info(`Giving the new drive of ${node.item} its storage`)
  await runStoragePlaybook(configurationApi, process.env, "vm-drive.yml", {
    needNic: false,
    extraVars: { vm_drive_apply: process.env.PVE_VM_DRIVE === "apply" },
  })
}

export default run
