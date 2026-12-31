import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import {
  ansibleKeyList,
  parseSshPublicKeys,
  savedHost,
  saveRebuiltHostKey,
} from "@ha/ssh-public-keys"
import { requireConfig } from "./config"
import { nodeName, vmId } from "./vm"

/**
 * Repairs an installed windows-dev VM that has no SSH server (the first-logon
 * script did not finish), so `deploy` can reach it. The playbook runs on pve-next and
 * uses the QEMU guest agent to run the SSH setup script in the guest, with the public
 * keys of `windows-dev/public` (one per line) as the authorized keys. No password is involved.
 * `deploy` runs the same step (`ensureSshServer`) itself when SSH does not work.
 * A new SSH server makes its own host key, so the key is saved at the end, read through the
 * guest agent as well.
 */
const ensureSshServer = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const pveHost = await savedHost(configurationApi, nodeName)
  const sshKeys = parseSshPublicKeys(
    "windows-dev/public",
    await requireConfig(configurationApi, "windows-dev/public"),
  )
  const ip = await requireConfig(configurationApi, "windows-dev/ip")

  await runPlaybook(
    path.join(__dirname, "..", "src", "provision", "enable-ssh.yml"),
    [pveHost],
    {
      pve_node: nodeName,
      vm_id: vmId,
      guest_ip: ip.trim(),
    },
    undefined,
    { authorized_ssh_keys: ansibleKeyList(sshKeys) },
  )
  await saveRebuiltHostKey("windows-dev", pveHost)
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await ensureSshServer(configurationApi)
  logger.info(
    "sshd listens in windows-dev. Run `yarn nx run windows-dev:deploy`.",
  )
}

export { ensureSshServer }
export default run
