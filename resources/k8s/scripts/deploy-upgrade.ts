import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"
import { nodeHostname } from "./node"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "k8s/ip")
  const hostname = nodeHostname

  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "deploy-upgrade.yml"),
    [ip],
    { hostname },
  )
}

export default run
