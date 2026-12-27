import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"

import { runStoragePlaybook } from "./storage-target"

/**
 * Adds the storage bridge (vmbr1) over the spare port of the node and nothing else: the
 * network, storage and backup steps of `deploy` are not run, and vmbr0 is not reloaded.
 * The node is pve-next, or the node PVE_NODE names (pve-node-2). The port is PVE_STORAGE_NIC
 * and has no default. The play reports first and writes only with PVE_STORAGE_BRIDGE=apply;
 * it needs no cable. Logs in as root like `deploy-gpu`. Run `verify-storage` (or
 * `verify-node-ready` for a node) after it.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Adding the storage bridge")
  await runStoragePlaybook(configurationApi, process.env, "storage-bridge.yml", {
    needNic: true,
  })
}

export default run
