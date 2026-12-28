import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  parseSshPublicKeys,
  probeSshLogin,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import { execFile } from "node:child_process"
import { requireConfig } from "./config"
import { nodeName } from "./vm"

/** The admin user `nx run pve:deploy` creates, which the plays name as remote_user. */
const hostUser = "andrew"

// Time for a person to answer the approval prompt of the agent that holds the key.
const approvalMs = 120_000

type PveHost = {
  host: string
  /** Ansible's ssh options for the plays that run on the host. */
  sshVars: Record<string, string>
}

/**
 * Asks the agent for a signature with the identity these ssh options name, so that an agent
 * that wants a person's approval (1Password) shows its prompt now. ssh would ask only during
 * the login, which gives up after seconds. The login right after decides whether the key
 * works, so a failure here ends nothing: the agent may not hold this key.
 */
const requestApproval = async (sshCommonArgs: string): Promise<void> => {
  const option = (name: string) =>
    new RegExp(`${name}=(\\S+)`).exec(sshCommonArgs)?.[1] ?? ""
  const publicKey = option("IdentityFile").replace(/(\.pub)?$/, ".pub")
  await new Promise<void>((resolve) => {
    const signer = execFile(
      "ssh-keygen",
      ["-Y", "sign", "-n", "home-ops", "-f", publicKey],
      {
        env: { ...process.env, SSH_AUTH_SOCK: option("IdentityAgent") },
        timeout: approvalMs,
      },
      () => resolve(),
    )
    signer.stdin?.on("error", () => undefined)
    signer.stdin?.end(`firstmate-vm: log in to ${nodeName}\n`)
  })
}

/**
 * The login to the VM's Proxmox host for the plays that run there as root. It goes to the host
 * whose key is saved as pve-next/ssh-host-key and to no other: provision hands it the keyring
 * password, and resize-disk changes what holds the VM's data. The operator keys are those
 * `nx run pve:deploy` authorizes; each is tried on its own connection.
 */
const withPveHost = async <T>(
  configurationApi: ConfigurationApi<Configuration>,
  use: (pveHost: PveHost) => Promise<T>,
): Promise<T> => {
  const host = (await requireConfig(configurationApi, "pve-next/host")).trim()
  const keys = parseSshPublicKeys(
    "proxmox-ssh-key/public",
    await requireConfig(configurationApi, "proxmox-ssh-key/public"),
  )
  const hostKey = await requireConfig(configurationApi, "pve-next/ssh-host-key")
  const destination = `${hostUser}@${host}`
  return withSshPublicKeyIdentities(
    keys,
    "publickey",
    async (select) => {
      const { found, ansibleVars } = await select(async (args) => {
        await requestApproval(args)
        return probeSshLogin(destination, args)
      })
      if (!found) {
        throw new Error(
          `No key of proxmox-ssh-key/public logs in to ${destination}, or the host does not answer with the key saved in pve-next/ssh-host-key. Nothing was changed. Check that the SSH agent is unlocked and holds one of those keys. If the host was reinstalled, read its new key at its console and save that.`,
        )
      }
      return use({ host, sshVars: ansibleVars })
    },
    { destination, hostKey },
  )
}

export { withPveHost }
