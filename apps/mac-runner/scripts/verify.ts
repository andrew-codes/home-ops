import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { devtoolsGate, withHost } from "./host"

/**
 * Check of the Mac: PASS or FAIL for each item, a non-zero exit when any fails.
 * It changes nothing, uses no password (sudo is the passwordless sudoers file
 * the deploy wrote, which is itself checked) and reads no secret.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  await withHost(configurationApi, options, async (host) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "verify.yml"),
      [host.ip],
      { ...host.hostVars, ...devtoolsGate(options) },
      undefined,
      host.secretVars,
    )
  })
}

export default run
