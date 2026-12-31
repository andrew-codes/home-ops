import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import {
  ansibleKeyList,
  parseSshPublicKeys,
  savedHost,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import type { MachineHost } from "@ha/ssh-public-keys"
import { requireConfig } from "./config"
import { canLogin, waitForPort } from "./ssh-probe"
import { assertAdminUsername, assertIpv4, vmName } from "./vm"

const sshWaitMs = 120_000

type Guest = {
  /** The guest with its saved host key, for runPlaybook. */
  host: MachineHost
  username: string
  /**
   * Variables both plays need: how Ansible reaches the guest over SSH as the admin
   * user, and the address the guest pushes its metrics to.
   */
  guestVars: Record<string, any>
  /** The keys of firstmate-vm/public, each `<type> <base64> [comment]`. */
  operatorKeys: string[]
  /** The operator keys as Ansible data, for runPlaybook's secret variables. */
  secretVars: Record<string, any>
}

/**
 * The deploy-side connection to the guest: the address, the admin account and
 * the operator keys from 1Password. The admin password is not read here; only
 * `deploy` reads it. `firstmate-vm/public` lists the keys (the agent
 * holds the private halves); each is tried on its own connection and the first that
 * logs in is used. A guest that accepts none of them, or has no SSH
 * server yet, stops the run with a message naming what to do.
 */
const withGuest = async <T>(
  configurationApi: ConfigurationApi<Configuration>,
  use: (guest: Guest) => Promise<T>,
  {
    observability = true,
    existingSshOnly = false,
  }: { observability?: boolean; existingSshOnly?: boolean } = {},
): Promise<T> => {
  const ip = assertIpv4(
    await requireConfig(configurationApi, "firstmate-vm/ip"),
  )
  const host = await savedHost(configurationApi, "firstmate-vm", ip)
  const username = assertAdminUsername(
    await requireConfig(configurationApi, "firstmate-vm/username"),
  )
  const sshPublicKeys = parseSshPublicKeys(
    "firstmate-vm/public",
    await requireConfig(configurationApi, "firstmate-vm/public"),
  )
  const observabilityHost = observability
    ? assertIpv4(await requireConfig(configurationApi, "k8s/ip"), "k8s/ip")
    : undefined

  return withSshPublicKeyIdentities(
    sshPublicKeys,
    "publickey",
    async (select) => {
      // One key per fresh connection, so a long list cannot use up the server's
      // MaxAuthTries before the key the guest holds.
      const login = (args: string) => canLogin(ip, username, args)
      let identity = await select(login)
      if (!identity.found) {
        if (existingSshOnly) {
          throw new Error(
            "SSH to firstmate failed. This deploy only uses the SSH server that is there: it does not wait for one.",
          )
        }
        logger.info(
          `${username}@${ip} does not accept an operator key yet; waiting for SSH.`,
        )
        await waitForPort(
          ip,
          22,
          sshWaitMs,
          `${vmName} (${ip}) does not answer on port 22 ${sshWaitMs / 1000}s after the run started. Run \`yarn nx run firstmate-vm:provision\` first, or check the VM in the Proxmox console.`,
        )
        identity = await select(login)
        if (!identity.found) {
          throw new Error(
            `SSH to ${username}@${ip} answers but rejects every key in firstmate-vm/public. The admin user and its key come from cloud-init when the VM is first created; check that 1Password holds the key the VM was provisioned with and that the agent has its private half.`,
          )
        }
      }

      return use({
        host,
        username,
        operatorKeys: sshPublicKeys,
        secretVars: { admin_ssh_public_keys: ansibleKeyList(sshPublicKeys) },
        guestVars: {
          ansible_user: username,
          ansible_connection: "ssh",
          ...identity.ansibleVars,
          ansible_port: 22,
          vm_name: vmName,
          admin_username: username,
          ...(observabilityHost
            ? { observability_host: observabilityHost }
            : {}),
        },
      })
    },
    {
      destination: `${username}@${ip}`,
      host,
      direct: existingSshOnly,
    },
  )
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
