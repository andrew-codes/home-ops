import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Updating Tailscale on the existing exit node")
  const host = await savedHost(configurationApi, "tailscale")
  await runPlaybook(path.join(__dirname, "..", "src", "update", "index.yml"), [
    host,
  ])
}

export default run
