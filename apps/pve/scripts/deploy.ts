import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import path from "path"

import { withOperatorIdentity } from "./operator-identity"

/**
 * Sets up pve-next. The root password is read from 1Password here and reaches
 * ansible-playbook through a private file (see runPlaybook's secretVars), so it is
 * never on a command line or in a log. Settings that are not secret and do not
 * change per run live in src/deploy/vars/pve-next.yml.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Deploying pve-next host configuration")

  const pveNextHost = await configurationApi.get("pve-next/host")
  const rootPassword = await configurationApi.get("pve-next/password")
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")
  const truenasHost = await configurationApi.get("truenas/ip")
  const isoShare = await configurationApi.get("pve-next-iso/share")
  const isoUsername = await configurationApi.get("pve-next-iso/username")
  const isoPassword = await configurationApi.get("pve-next-iso/password")
  const pbsHost = await configurationApi.get("pbs/ip")
  const pbsUsername = await configurationApi.get("pbs/backup-username")
  const pbsPassword = await configurationApi.get("pbs/backup-password")
  const pbsFingerprint = await configurationApi.get("pbs/fingerprint")
  const nutMonitorUsername = await configurationApi.get("nut/monitor-username")
  const nutMonitorPassword = await configurationApi.get("nut/monitor-password")

  const deployPath = path.join(__dirname, "..", "src", "deploy")
  await withOperatorIdentity(
    operatorKeys,
    pveNextHost,
    (sshCommonArgs, sshPublicKeys) =>
      runPlaybook(
        path.join(deployPath, "index.yml"),
        [pveNextHost],
        {
          // Key first, password as the fallback: the first run has only the password,
          // and once the playbook has run, root accepts keys only.
          ansible_ssh_common_args: sshCommonArgs,
          nas_iso_host: truenasHost,
          nas_iso_share: isoShare,
          nas_iso_username: isoUsername,
          pbs_host: pbsHost,
          pbs_username: pbsUsername,
          pbs_fingerprint: pbsFingerprint,
          // The UPS (NUT) server is the TrueNAS box, see apps/truenas.
          nut_server_host: truenasHost,
          nut_server_port: 3493,
          nut_ups_name: "ups",
          nut_monitor_username: nutMonitorUsername,
        },
        undefined,
        {
          // In the private vars file with the passwords, so a comment holding a quote
          // or a colon cannot break the command line.
          ssh_public_keys: ansibleKeyList(sshPublicKeys),
          ansible_password: rootPassword,
          nas_iso_password: isoPassword,
          pbs_password: pbsPassword,
          nut_monitor_password: nutMonitorPassword,
        },
      ),
  )
}

export default run
