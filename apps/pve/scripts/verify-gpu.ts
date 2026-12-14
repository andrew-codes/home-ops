import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

import { withOperatorIdentity } from "./operator-identity"

/**
 * Checks, read-only, that the GPU passthrough preparation is live on pve-next: run it
 * after the reboot `deploy-gpu` asks for, as often as you like. Prints PASS or FAIL for
 * the kernel command line, the IOMMU groups, the vfio-pci binding of each NVIDIA
 * function, the IOMMU group isolation and the reset_method, and fails when any check
 * fails. It changes nothing. Logs in as root with the password from 1Password, like
 * `deploy`, so it works whether or not the admin user exists yet.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Verifying the GPU passthrough on pve-next")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(__dirname, "..", "src", "deploy", "gpu-verify.yml")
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
