import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import deploy from "./deploy"

// nx lets a command line replace a target's options, such as `--only`, so what this
// target may run is fixed here and its own options are not passed on.
const run = (
  configurationApi: ConfigurationApi<Configuration>,
  context?: unknown,
): Promise<void> => deploy(configurationApi, context, { only: "verify" })

export default run
