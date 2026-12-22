import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import path from "path"

import { resolveNode } from "./node"
import { withOperatorIdentity } from "./operator-identity"

/**
 * Sets up pve-next, or with PVE_NODE the node of that 1Password item (see node.ts). The passwords are read from 1Password here and reach
 * ansible-playbook in its environment (see runPlaybook's secretVars), so they are
 * never on a command line or in a log. The root password goes only to a run that
 * no operator key logs in to, the first one (see operator-identity.ts). Settings
 * that are not secret and do not change per run live in src/deploy/vars/pve-next.yml.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const node = await resolveNode(configurationApi, process.env, {
    network: true,
  })
  logger.info(`Deploying ${node.item} host configuration`)

  const pveNextHost = node.host
  const rootPassword = await node.rootPassword()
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
    rootPassword,
    (login, sshPublicKeys) =>
      runPlaybook(
        path.join(deployPath, "index.yml"),
        [pveNextHost],
        {
          // The operator key once one logs in, the password only before: the first run has
          // only the password, and once the playbook has run, root accepts keys only.
          ...login.vars,
          ...node.vars,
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
          // A secret variable with the passwords, off the command line, so a comment
          // holding a quote or a colon cannot break it.
          ...login.secretVars,
          ssh_public_keys: ansibleKeyList(sshPublicKeys),
          nas_iso_password: isoPassword,
          pbs_password: pbsPassword,
          nut_monitor_password: nutMonitorPassword,
        },
      ),
  )
}

export default run
