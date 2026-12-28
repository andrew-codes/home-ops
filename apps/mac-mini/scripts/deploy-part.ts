import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "node:path"
import { defaultOnePasswordVault } from "./config"
import { withHost } from "./host"
import { runPlaybook } from "./playbook"

const parts = ["op", "crew-tools"]

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const part = options?.part
  if (typeof part !== "string" || !parts.includes(part)) {
    throw new Error(`Choose one Mac mini deploy part: ${parts.join(", ")}.`)
  }
  if (process.env.MAC_RUNNER_PASSWORD !== undefined) {
    throw new Error(
      "deploy-part uses no password. Run it without MAC_RUNNER_PASSWORD.",
    )
  }
  process.env.OP_VAULT ||= defaultOnePasswordVault
  await withHost(
    configurationApi,
    options,
    (host) =>
      runPlaybook(
        path.join(__dirname, "..", "src", "deployment", "part.yml"),
        host.ip,
        { ...host.hostVars, mac_mini_part: part },
        {},
      ),
    { knownHostOnly: true },
  )
}

export default run
