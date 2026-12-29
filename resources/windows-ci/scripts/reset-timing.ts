import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { resetDir } from "./paths"
import { loadNode } from "./settings"

/** Prints how long each stage of one reset of the running service took. Read-only. */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { nodeHost } = await loadNode(configurationApi)
  await runPlaybook(path.join(resetDir, "timing.yml"), {
    playChecks: [nodeHost],
  })
}

export default run
