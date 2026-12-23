import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { requirePveNext } from "./node"
import { withOperatorIdentity } from "./operator-identity"
import { storageVars } from "./storage-vars"

/**
 * Checks, read-only, that the storage bridge is live on pve-next: prints PASS or FAIL per
 * check and fails when any fails. The link check needs the cable, so it waits for
 * STORAGE_LINKS_CABLED=confirmed and is reported as PAUSED otherwise. It changes nothing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  requirePveNext(process.env, "verify-storage")
  logger.info("Verifying the storage bridge on pve-next")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "storage-verify.yml",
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
