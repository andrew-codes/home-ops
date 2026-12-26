import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "node:path"
import { defaultOnePasswordVault } from "./config"
import { withHost } from "./host"
import { runPlaybook } from "./playbook"

/**
 * Check of the Mac: PASS or FAIL for each item, a non-zero exit when any fails. It changes
 * nothing, reads every item from the Mac (`--devtools=false` is a deploy shortcut and never
 * excuses a missing item), uses no password (sudo is the passwordless sudoers file the deploy
 * wrote, which is itself checked) and reads no secret.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  if (process.env.MAC_RUNNER_PASSWORD !== undefined) {
    throw new Error(
      "verify uses no password, and one in its environment would reach every program it starts. Run it without MAC_RUNNER_PASSWORD.",
    )
  }
  // nx runs verify without OP_VAULT, and the 1Password reader needs it to find the Mac's address.
  process.env.OP_VAULT ||= defaultOnePasswordVault
  await withHost(configurationApi, options, (host) =>
    runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "verify.yml"),
      host.ip,
      host.hostVars,
      host.secretVars,
    ),
  )
}

export default run
