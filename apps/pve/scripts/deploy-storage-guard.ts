import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { defaultNode, resolveNode } from "./node"
import { runStoragePlaybook } from "./storage-target"
import { storageVars } from "./storage-vars"

/**
 * Installs the storage port guard on the node (pve-next, or a node PVE_NODE names) and nothing
 * else: a systemd timer that puts the storage port's network chip back when it falls off the
 * PCIe bus, and turns off power saving for that chip and its parent port. The network, bridge,
 * GPU, metrics and backup steps are not run, and the kernel command line and the boot files are
 * not touched. The port is PVE_STORAGE_NIC and has no default. The play refuses a port that is
 * not the Intel I226-V the guard repairs, before anything is written. pve-next logs in as it
 * always has; a node of its own logs in as the other storage steps do, with its host key pinned.
 * It ends by printing whether the guard runs and power saving is off.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Installing the storage port guard")
  const observabilityHost = await configurationApi.get("k8s/ip")
  const node = await resolveNode(configurationApi, process.env)
  const { pve_storage_nic } = storageVars(process.env, { needNic: true })

  if (node.item !== defaultNode) {
    await runStoragePlaybook(configurationApi, process.env, "storage-guard.yml", {
      needNic: true,
      extraVars: { observability_host: observabilityHost, storage_guard_login: "root" },
    })
    return
  }

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "storage-guard.yml",
  )
  await runPlaybook(playbook, [node.host], {
    observability_host: observabilityHost,
    pve_storage_nic,
  })
}

export default run
