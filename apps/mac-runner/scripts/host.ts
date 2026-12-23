import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  ansibleKeyList,
  parseSshPublicKeys,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import { readFile } from "node:fs/promises"
import { requireValue } from "./config"
import { canLogin } from "./ssh-probe"

type Host = {
  ip: string
  username: string
  /** How Ansible reaches the Mac over SSH, and who the admin user is. */
  hostVars: Record<string, any>
  /** The operator keys as Ansible data, for runPlaybook's secret variables. */
  secretVars: Record<string, any>
}

// macOS account names: what the account's home folder and the sudoers line use.
// Nothing else reaches a command line or a file name.
const accountName = /^[a-z_][a-z0-9_-]{0,30}$/

const assertAccountName = (value: string, label: string): string => {
  if (!accountName.test(value)) {
    throw new Error(
      `${label} must be a lowercase macOS account name (letters, digits, - and _).`,
    )
  }
  return value
}

const assertIpv4 = (value: string): string => {
  const parts = value.split(".")
  const valid =
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  if (!valid) {
    throw new Error("The Mac's address must be an IPv4 address.")
  }
  return value
}

/** Where the Mac's SSH keys come from: a file of public keys, else the list firstmate already uses. */
const readKeys = async (
  configurationApi: ConfigurationApi<Configuration>,
  keysFile: string | undefined,
) =>
  keysFile
    ? parseSshPublicKeys(keysFile, await readFile(keysFile, "utf8"))
    : parseSshPublicKeys(
        "firstmate-vm/public",
        await requireValue(configurationApi, "firstmate-vm/public", undefined),
      )

/**
 * The deploy-side connection to the Mac: its address and admin account, and the
 * operator keys. Each key is tried on its own connection and the first that
 * logs in is used, so the key list the play then writes always holds the one
 * that got in. The password is not read here.
 */
const withHost = async <T>(
  configurationApi: ConfigurationApi<Configuration>,
  options: Record<string, unknown> | undefined,
  use: (host: Host) => Promise<T>,
): Promise<T> => {
  const ip = assertIpv4(
    await requireValue(
      configurationApi,
      "mac-runner/ip",
      options?.host as string | undefined,
    ),
  )
  const username = assertAccountName(
    await requireValue(
      configurationApi,
      "mac-runner/username",
      options?.user as string | undefined,
    ),
    "The Mac's admin account",
  )
  const keys = await readKeys(
    configurationApi,
    options?.sshPublicKeysFile as string | undefined,
  )

  return withSshPublicKeyIdentities(
    keys,
    "publickey",
    async (select) => {
      const identity = await select((args) => canLogin(ip, username, args))
      if (!identity.found) {
        throw new Error(
          `SSH to ${username}@${ip} rejects every key in the operator list, the Mac does not answer, or its host key changed. Check that Remote Login is on and that one of the keys is in the account's authorized_keys; after a wipe, forget the old host key (README, "After a wipe").`,
        )
      }
      return use({
        ip,
        username,
        secretVars: { admin_ssh_public_keys: ansibleKeyList(keys) },
        hostVars: {
          ansible_user: username,
          ansible_connection: "ssh",
          ...identity.ansibleVars,
          ansible_port: 22,
          admin_username: username,
        },
      })
    },
    { destination: `${username}@${ip}`, strictHostKeys: true, port: 22 },
  )
}

/** `--devtools=false` on the Nx target skips devtools (the long step). */
const devtoolsGate = (
  options?: Record<string, unknown>,
): Record<string, boolean> => {
  const value = String(options?.devtools)
  if (value === "true") return { devtools_enabled: true }
  if (value === "false") return { devtools_enabled: false }
  return {}
}

export { assertAccountName, assertIpv4, devtoolsGate, withHost }
export type { Host }
