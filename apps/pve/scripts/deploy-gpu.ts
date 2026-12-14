import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { withOperatorIdentity } from "./operator-identity"

/**
 * Prepares pve-next for the RTX 5080 passthrough and nothing else: the same GPU tasks
 * `deploy` runs under the tag `gpu`, without rewriting the network, storage or backup
 * configuration. It reports the host first (read-only), stops if the card shares an
 * IOMMU group with other devices, changes only what differs, and never reboots: when a
 * reboot is needed it says so, and it takes down every guest on pve-next. Logs in as
 * root with the password from 1Password, handed to ansible-playbook in a private file
 * (see runPlaybook's secretVars), like `deploy`. Run `verify-gpu` after the reboot.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Preparing pve-next for the GPU passthrough")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "gpu-passthrough.yml",
  )
  await withOperatorIdentity(operatorKeys, pveNextHost, (sshCommonArgs) =>
    runPlaybook(
      playbook,
      [pveNextHost],
      {
        // Key first, password as the fallback: the first run has only the password,
        // and once the playbook has run, root accepts keys only.
        ansible_ssh_common_args: sshCommonArgs,
      },
      undefined,
      { ansible_password: rootPassword },
    ),
  )
}

export default run
