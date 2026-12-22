import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { requirePveNext } from "./node"
import { withOperatorIdentity } from "./operator-identity"
import { storageVars } from "./storage-vars"

/**
 * Prints every physical port of pve-next with its link, speed, address and bridge, and the
 * bridges with their ports, so the captain can choose the spare port for PVE_STORAGE_NIC.
 * Read-only: it changes nothing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  requirePveNext(process.env, "probe-storage")
  logger.info("Probing the ports of pve-next")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "storage-probe.yml",
  )
  await withOperatorIdentity(operatorKeys, pveNextHost, rootPassword, (login) =>
    runPlaybook(
      playbook,
      [pveNextHost],
      {
        // The operator key, or the password before one logs in, like `deploy`.
        ...login.vars,
        ...storageVars(process.env, { needNic: false }),
      },
      undefined,
      login.secretVars,
    ),
  )
}

export default run
