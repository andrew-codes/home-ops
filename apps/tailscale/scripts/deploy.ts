import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"
import deployObservability from "./deploy-observability"

/**
 * Sets up Tailscale on the exit node and joins it to the tailnet.
 * src/deployment/index.yml says how the auth key reaches Tailscale from there.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying Tailscale")
  const host = await savedHost(configurationApi, "tailscale")
  const authKey = await configurationApi.get("tailscale/auth-key")
  const subnetRoutes = (
    await configurationApi.get("tailscale/subnet-routes")
  ).split(",")

  const deploymentPath = path.join(__dirname, "..", "src", "deployment")
  // An environment variable, which the play reads with lookup('env', ...): the
  // command line is visible in the process list, and a file stays behind when the run
  // is killed. It is set for this call only, because shelljs writes the whole
  // environment to a temporary file whenever it runs a command synchronously.
  process.env.TAILSCALE_AUTH_KEY = authKey
  try {
    await runPlaybook(path.join(deploymentPath, "index.yml"), [host], {
      hostname: "tailscale",
      subnetRoutes: subnetRoutes.join(","),
    })
  } finally {
    delete process.env.TAILSCALE_AUTH_KEY
  }

  await deployObservability(configurationApi)
}

export default run
