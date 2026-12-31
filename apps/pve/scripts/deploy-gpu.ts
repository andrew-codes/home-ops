import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

import { defaultNode, requirePveNext } from "./node"
import { withOperatorIdentity } from "./operator-identity"

/**
 * Prepares pve-next for the RTX 5080 passthrough and nothing else: the same GPU tasks
 * `deploy` runs under the tag `gpu`, without rewriting the network, storage or backup
 * configuration. It reports the host first (read-only), stops if the card shares an
 * IOMMU group with other devices, changes only what differs, and never reboots: when a
 * reboot is needed it says so, and it takes down every guest on pve-next. Logs in as
 * root like `deploy`: with the operator key, or with the password from 1Password when no
 * key logs in yet (see operator-identity.ts). Run `verify-gpu` after the reboot.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  requirePveNext(process.env, "deploy-gpu")
  logger.info("Preparing pve-next for the GPU passthrough")

  const pveNext = await savedHost(configurationApi, defaultNode)
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "gpu-passthrough.yml",
  )
  await withOperatorIdentity(operatorKeys, pveNext, rootPassword, (login) =>
    runPlaybook(
      playbook,
      [pveNext],
      // The operator key once one logs in, the password only before: the first run has
      // only the password, and once the playbook has run, root accepts keys only.
      login.vars,
      undefined,
      login.secretVars,
    ),
  )
}

export default run
