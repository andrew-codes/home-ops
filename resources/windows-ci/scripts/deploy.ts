import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { saveCleanSnapshot } from "./snapshot"

/** Sets up a new VM and saves its first clean snapshot. */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const snapshot = await saveCleanSnapshot(configurationApi, {
    fromClean: false,
  })
  logger.info(`Saved the clean snapshot ${snapshot}. The VM is shut down.`)
}

export default run
