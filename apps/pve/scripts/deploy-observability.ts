import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { resolveNode } from "./node"

/**
 * Sends logs and metrics from pve-next, or with PVE_NODE from that node (see node.ts), to the cluster, without running the
 * host-specific steps of `deploy` (network, storage, GPU, NUT). Run it after the
 * k8s-main VM is restored onto pve-next: the log forwarding check needs the
 * Kubernetes node to answer. It logs in as the admin user `andrew` (`pve_admin_user` in
 * vars/pve-next.yml), which the `deploy` target creates, with
 * the operator's SSH key, so it handles no secret.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await resolveNode(configurationApi, process.env)
  logger.info(`Deploying ${node.item} observability configuration`)

  const observabilityHost = await configurationApi.get("k8s/ip")
  const pveNextHost = node.host

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "observability.yml",
  )
  await runPlaybook(playbook, [pveNextHost], {
    ...node.vars,
    observability_host: observabilityHost,
  })
}

export default run
