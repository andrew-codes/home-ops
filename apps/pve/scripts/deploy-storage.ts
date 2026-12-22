import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { requirePveNext } from "./node"
import { withOperatorIdentity } from "./operator-identity"
import { storageVars } from "./storage-vars"

/**
 * Adds the storage bridge (vmbr1) over the spare port of pve-next and nothing else: the
 * network, storage and backup steps of `deploy` are not run, and vmbr0 is not reloaded.
 * The port is PVE_STORAGE_NIC and has no default. The play reports first and writes only
 * with PVE_STORAGE_BRIDGE=apply; it needs no cable. Logs in as root like `deploy-gpu`. Run
 * `verify-storage` after it.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  requirePveNext(process.env, "deploy-storage")
  logger.info("Adding the storage bridge to pve-next")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "storage-bridge.yml",
  )
  await withOperatorIdentity(operatorKeys, pveNextHost, rootPassword, (login) =>
    runPlaybook(
      playbook,
      [pveNextHost],
      {
        // The operator key, or the password before one logs in, like `deploy`.
        ...login.vars,
        ...storageVars(process.env, { needNic: true }),
      },
      undefined,
      login.secretVars,
    ),
  )
}

export default run
