import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { requireConfig } from "./config"
import { nodeName, vmId } from "./vm"

/**
 * Repairs an installed windows-dev VM that has no SSH server (the first-logon
 * script did not finish), so `deploy` can reach it. The playbook runs on pve-next and
 * uses the QEMU guest agent to run the SSH setup script in the guest, with the public
 * half of `windows-dev/public` as the authorized key. No password is involved.
 * `deploy` runs the same step (`ensureSshServer`) itself when SSH does not work.
 */
const ensureSshServer = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const pveHost = await requireConfig(configurationApi, "pve-next/host")
  const sshKey = await requireConfig(configurationApi, "windows-dev/public")
  const ip = await requireConfig(configurationApi, "windows-dev/ip")

  await runPlaybook(
    path.join(__dirname, "..", "src", "provision", "enable-ssh.yml"),
    [pveHost],
    {
      pve_node: nodeName,
      vm_id: vmId,
      authorized_ssh_key: sshKey.trim(),
      guest_ip: ip.trim(),
    },
  )
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await ensureSshServer(configurationApi)
  logger.info("sshd listens in windows-dev. Run `nx run windows-dev:deploy`.")
}

export { ensureSshServer }
export default run
