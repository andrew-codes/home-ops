import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import path from "path"

import { defaultNode, resolveNode } from "./node"
import { withOperatorIdentity } from "./operator-identity"

// One address and nothing else: a mail target that reaches nobody would hide a failed backup.
// Before the "@" it takes what Proxmox takes (EMAIL_RE in its PVE::ParseUtils), less a leading "-".
// After it stands a DNS name, each label 63 characters at most. SMTP carries a mailbox of
// 254 characters at most, 64 of them before the "@".
const domainLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const emailPattern = new RegExp(
  `^(?!.{255})(?![^@]{65})[\\w+~][\\w+~-]*(?:\\.[\\w+~-]+)*@(?:${domainLabel}\\.)+${domainLabel}$`,
  "i",
)

const backupNotifyEmail = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<string> => {
  const email = (await configurationApi.get("pve-next/notify-email")).trim()
  if (!emailPattern.test(email)) {
    throw new Error(
      "The notify-email field of the pve-next item is not a single email address.",
    )
  }
  return email
}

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
  const node = await resolveNode(configurationApi, process.env)
  if (
    node.item !== defaultNode &&
    process.env.PVE_NODE_RESERVATION !== "confirmed"
  ) {
    // The installer leaves the bridge with a fixed address and the first reload moves it to
    // DHCP: without a reservation of that address the node can move and the play loses it.
    throw new Error(
      `${node.item} is deployed only after its router reservation is read back and equals the host field of its item. Set PVE_NODE_RESERVATION=confirmed once it does.`,
    )
  }
  logger.info(`Deploying ${node.item} host configuration`)

  const rootPassword = await node.rootPassword()
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")
  const truenasHost = await configurationApi.get("truenas/ip")
  // The ISO and PBS storages and the backup job are pve-next's, so a node that skips them
  // neither needs their credentials nor hands them to Ansible.
  const clusterObjects =
    node.item === defaultNode
      ? {
          vars: {
            nas_iso_host: truenasHost,
            nas_iso_share: await configurationApi.get("pve-next-iso/share"),
            nas_iso_username: await configurationApi.get(
              "pve-next-iso/username",
            ),
            pbs_host: await configurationApi.get("pbs/ip"),
            pbs_username: await configurationApi.get("pbs/backup-username"),
            pbs_fingerprint: await configurationApi.get("pbs/fingerprint"),
          },
          secretVars: {
            nas_iso_password: await configurationApi.get(
              "pve-next-iso/password",
            ),
            pbs_password: await configurationApi.get("pbs/backup-password"),
            backup_notify_email: await backupNotifyEmail(configurationApi),
          },
        }
      : { vars: {}, secretVars: {} }
  const nutMonitorUsername = await configurationApi.get("nut/monitor-username")
  const nutMonitorPassword = await configurationApi.get("nut/monitor-password")

  const deployPath = path.join(__dirname, "..", "src", "deploy")
  await withOperatorIdentity(
    operatorKeys,
    node.host,
    rootPassword,
    (login, sshPublicKeys) =>
      runPlaybook(
        path.join(deployPath, "index.yml"),
        [node.host],
        {
          // The operator key once one logs in, the password only before: the first run has
          // only the password, and once the playbook has run, root accepts keys only.
          ...login.vars,
          ...node.vars,
          ...clusterObjects.vars,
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
          ...clusterObjects.secretVars,
          nut_monitor_password: nutMonitorPassword,
        },
      ),
  )
}

export default run
