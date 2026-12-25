import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { saveCleanSnapshot } from "./snapshot"

/**
 * Updates the clean snapshot: starts it with no job, updates Windows, Git, Go and
 * the runner, and replaces it. A run that fails leaves the old snapshot in place.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const snapshot = await saveCleanSnapshot(configurationApi, {
    fromClean: true,
  })
  logger.info(`Replaced the clean snapshot with ${snapshot}.`)
}

export default run
