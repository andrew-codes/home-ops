import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import deployObservability from "./deploy-observability"

/**
 * Sets up Tailscale on the exit node and joins it to the tailnet. The auth key goes
 * to the play only through runPlaybook's private `secretVars` file, never on a command
 * line; src/deployment/index.yml says how it reaches Tailscale from there.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying Tailscale")
  const ip = await configurationApi.get("tailscale/ip")
  const authKey = await configurationApi.get("tailscale/auth-key")
  const subnetRoutes = (
    await configurationApi.get("tailscale/subnet-routes")
  ).split(",")

  const deploymentPath = path.join(__dirname, "..", "src", "deployment")
  await runPlaybook(
    path.join(deploymentPath, "index.yml"),
    [ip],
    {
      hostname: "tailscale",
      subnetRoutes: subnetRoutes.join(","),
    },
    undefined,
    { authKey },
  )

  await deployObservability(configurationApi)
}

export default run
