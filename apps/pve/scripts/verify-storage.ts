import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"

import { runStoragePlaybook } from "./storage-target"

/**
 * Checks, read-only, that the storage bridge is live on the node (pve-next, or the node
 * PVE_NODE names): prints PASS or FAIL per check and fails when any fails. The link check
 * needs the cable, so it waits for STORAGE_LINKS_CABLED=confirmed and is reported as PAUSED
 * otherwise. It changes nothing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Verifying the storage bridge")
  await runStoragePlaybook(
    configurationApi,
    process.env,
    "storage-verify.yml",
    { needNic: true },
  )
}

export default run
