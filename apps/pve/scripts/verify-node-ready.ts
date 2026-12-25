import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"

import { defaultNode, resolveNode } from "./node"
import { runStoragePlaybook } from "./storage-target"

/**
 * The file name of k8s-main's cloud-init user-data snippet on the node: resources/k8s writes
 * it as `<hostname>-user.yaml` with the hostname `k8s-main` (its nodeHostname). The name is
 * repeated here, not imported, because apps/pve does not depend on resources/k8s.
 */
const k8sMainSnippet = "k8s-main-user.yaml"

/**
 * Checks, read-only, that a node of its own (PVE_NODE, such as pve-node-2) is ready to take
 * k8s-main: the storage bridge (verify-storage's checks), the snippet k8s-main boots with, and
 * the negotiated link speed of every port, which HOO-544's outage estimate depends on. Refuses
 * pve-next, whose readiness is verify-storage's. It changes nothing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await resolveNode(configurationApi, process.env)
  if (node.item === defaultNode) {
    throw new Error(
      "verify-node-ready checks a node other than pve-next. Set PVE_NODE to its item, such as pve-node-2.",
    )
  }
  logger.info(`Checking ${node.item} is ready for k8s-main`)
  await runStoragePlaybook(configurationApi, process.env, "storage-verify.yml", {
    needNic: true,
    extraVars: { pve_ready_snippet: k8sMainSnippet },
  })
}

export default run
