import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { requirePveNext } from "./node"
import { storageVars } from "./storage-vars"

/**
 * Installs the storage port guard on pve-next and nothing else: a systemd timer that puts
 * the storage port's network chip back when it falls off the PCIe bus, and turns off power
 * saving for that chip and its parent port. The network, bridge, GPU, metrics and backup
 * steps are not run, and the kernel command line and the boot files are not touched. The
 * port is PVE_STORAGE_NIC and has no default. Logs in as the admin user with the
 * operator's SSH key, like `deploy-observability`, so it handles no secret. It ends by
 * printing whether the guard runs and power saving is off.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  requirePveNext(process.env, "deploy-storage-guard")
  logger.info("Installing the storage port guard on pve-next")

  const observabilityHost = await configurationApi.get("k8s/ip")
  const pveNextHost = await configurationApi.get("pve-next/host")
  const { pve_storage_nic } = storageVars(process.env, { needNic: true })

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "storage-guard.yml",
  )
  await runPlaybook(playbook, [pveNextHost], {
    observability_host: observabilityHost,
    pve_storage_nic,
  })
}

export default run
