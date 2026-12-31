import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

/**
 * Installs node_exporter, the blackbox exporter and the Tailscale metrics writer
 * on the exit node LXC, so the cluster's vmagent can scrape the tunnel and probe
 * DNS from the exit node. It does not change tailscaled's configuration, so it
 * can run on its own and again. The scrape jobs, alerts and the dashboard live in
 * the cluster and need nothing here.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying Tailscale exit node observability")
  const host = await savedHost(configurationApi, "tailscale")

  await runPlaybook(
    path.join(__dirname, "..", "src", "observability", "index.yml"),
    [host],
    {},
  )
}

export default run
