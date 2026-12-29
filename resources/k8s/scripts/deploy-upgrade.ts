import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"
import { nodeHostname } from "./node"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  context,
): Promise<void> => {
  const node = await savedHost(configurationApi, "k8s-main")
  const hostname = nodeHostname

  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "deploy-upgrade.yml"),
    [node],
    { hostname },
  )
}

export default run
