import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

/**
 * Points pve-next's Proxmox metric server at the VictoriaMetrics on the k8s-main
 * VM. Run it after k8s-main has been restored onto pve-next and `deploy` has created
 * the admin user `andrew` (`pve_admin_user` in vars/pve-next.yml). It logs in as that
 * user with the operator's SSH key, not a password, so it
 * handles no secret.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying pve-next metrics configuration")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const observabilityHost = await configurationApi.get("k8s/ip")

  const playbook = path.join(__dirname, "..", "src", "deploy", "metrics.yml")
  await runPlaybook(playbook, [pveNextHost], {
    observability_host: observabilityHost,
  })
}

export default run
