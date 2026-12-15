import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { requireConfig } from "./config"
import { withOperatorIdentity } from "./operator-identity"
import { canLogin, waitForPort } from "./ssh-probe"
import {
  assertAdminUsername,
  assertIpv4,
  assertSshPublicKey,
  vmName,
} from "./vm"

const sshWaitMs = 120_000

type Guest = {
  ip: string
  username: string
  sshPublicKey: string
  /**
   * Variables both plays need: how Ansible reaches the guest over SSH as the admin
   * user, and the address the guest pushes its metrics to.
   */
  guestVars: Record<string, any>
}

/**
 * The deploy-side connection to the guest: the address, the admin account and
 * the operator key from 1Password. The admin password is not read here; only
 * `deploy` reads it. SSH offers only the key `firstmate-vm/public` (the agent
 * holds the private half), and a guest that does not accept it, or has no SSH
 * server yet, stops the run with a message naming what to do.
 */
const withGuest = async <T>(
  configurationApi: ConfigurationApi<Configuration>,
  use: (guest: Guest) => Promise<T>,
): Promise<T> => {
  const ip = assertIpv4(
    await requireConfig(configurationApi, "firstmate-vm/ip"),
  )
  const username = assertAdminUsername(
    await requireConfig(configurationApi, "firstmate-vm/username"),
  )
  const sshPublicKey = assertSshPublicKey(
    await requireConfig(configurationApi, "firstmate-vm/public"),
  )
  const observabilityHost = assertIpv4(
    await requireConfig(configurationApi, "k8s/ip"),
    "k8s/ip",
  )

  return withOperatorIdentity(sshPublicKey, async (sshCommonArgs) => {
    if (!(await canLogin(ip, username, sshCommonArgs))) {
      logger.info(
        `${username}@${ip} does not accept the operator key yet; waiting for SSH.`,
      )
      await waitForPort(
        ip,
        22,
        sshWaitMs,
        `${vmName} (${ip}) does not answer on port 22 ${sshWaitMs / 1000}s after the run started. Run \`nx run firstmate-vm:provision\` first, or check the VM in the Proxmox console.`,
      )
      if (!(await canLogin(ip, username, sshCommonArgs))) {
        throw new Error(
          `SSH to ${username}@${ip} answers but rejects the key in firstmate-vm/public. The admin user and its key come from cloud-init when the VM is first created; check that 1Password holds the key the VM was provisioned with and that the agent has its private half.`,
        )
      }
    }

    return use({
      ip,
      username,
      sshPublicKey,
      guestVars: {
        ansible_user: username,
        ansible_connection: "ssh",
        ansible_ssh_common_args: sshCommonArgs,
        ansible_port: 22,
        vm_name: vmName,
        admin_username: username,
        admin_ssh_public_key: sshPublicKey,
        observability_host: observabilityHost,
      },
    })
  })
}

/**
 * `--devtools=true|false` on the nx target overrides the gate in
 * src/deployment/vars/main.yml. Anything else leaves the file's value.
 */
const devtoolsGate = (
  options?: Record<string, unknown>,
): Record<string, boolean> => {
  const value = String(options?.devtools)
  if (value === "true") return { devtools_enabled: true }
  if (value === "false") return { devtools_enabled: false }
  return {}
}

export { devtoolsGate, withGuest }
export type { Guest }
