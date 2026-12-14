import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { devtoolsGate, withGuest } from "./guest"

/**
 * Check of the guest: PASS or FAIL for each item, a non-zero exit when any fails.
 * Its only write is one probe file, created and removed in the Home Assistant
 * share's .git. It does not read the admin password.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  await withGuest(configurationApi, async (guest) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "verify.yml"),
      [guest.ip],
      { ...guest.connectionVars, ...devtoolsGate(options) },
      undefined,
      guest.secretVars,
    )
  })
}

export default run
