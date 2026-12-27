import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"

import { runStoragePlaybook } from "./storage-target"

/**
 * Prints every physical port of the node (pve-next, or the node PVE_NODE names) with its
 * link, speed, chip and bridge, and the bridges with their ports, so the captain can choose
 * the spare port for PVE_STORAGE_NIC. Read-only: it changes nothing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Probing the ports")
  await runStoragePlaybook(configurationApi, process.env, "storage-probe.yml", {
    needNic: false,
  })
}

export default run
