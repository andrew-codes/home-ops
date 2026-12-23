import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { resolveNode } from "./node"

/**
 * Points pve-next's Proxmox metric server at the VictoriaMetrics on the k8s-main
 * VM, or with PVE_NODE the metric server of the cluster that node is in (see node.ts). Run it after k8s-main has been restored onto pve-next and `deploy` has created
 * the admin user `andrew` (`pve_admin_user` in vars/pve-next.yml). It logs in as that
 * user with the operator's SSH key, not a password, so it
 * handles no secret.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await resolveNode(configurationApi, process.env)
  logger.info(`Deploying ${node.item} metrics configuration`)

  const pveNextHost = node.host
  const observabilityHost = await configurationApi.get("k8s/ip")

  const playbook = path.join(__dirname, "..", "src", "deploy", "metrics.yml")
  await runPlaybook(playbook, [pveNextHost], {
    ...node.vars,
    observability_host: observabilityHost,
  })
}

export default run
