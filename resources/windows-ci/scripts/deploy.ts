import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { saveCleanSnapshot } from "./snapshot"

/**
 * Sets up a new VM and saves its first clean snapshot. With `--watchdog=true`, for a run nobody
 * watches, it gives up when the VM stays down.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const snapshot = await saveCleanSnapshot(configurationApi, {
    fromClean: false,
    watchdog: String(options?.watchdog) === "true",
  })
  logger.info(`Saved the clean snapshot ${snapshot}. The VM is shut down.`)
}

export default run
