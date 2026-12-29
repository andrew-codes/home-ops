import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHosts } from "@ha/ssh-public-keys"
import path from "path"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Updating Pi-hole")
  const hosts = await savedHosts(configurationApi, ["pihole", "pihole2"])

  const updatePath = path.join(__dirname, "..", "src", "update")
  await runPlaybook(path.join(updatePath, "index.yml"), hosts)
}

export default run
