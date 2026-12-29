import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { parseHostKey, withPinnedPasswordLogin } from "@ha/ssh-public-keys"

const reader =
  (configurationApi: ConfigurationApi<Configuration>) =>
  async (name: string): Promise<string> =>
    (
      await (configurationApi.get as (name: string) => Promise<string>)(name)
    ).trim()

/**
 * Logs in to the PBS VM with its password, which goes only to the machine that holds the host key
 * saved as pbs/ssh-host-key. The password is read last, so a bad saved value stops before it.
 */
const withPbsLogin = async (
  configurationApi: ConfigurationApi<Configuration>,
  play: (login: {
    ip: string
    vars: Record<string, string>
    secretVars: { ansible_password: string }
  }) => Promise<void>,
): Promise<void> => {
  const read = reader(configurationApi)
  const savedKey = await read("pbs/ssh-host-key")
  let hostKey: string
  try {
    hostKey = parseHostKey(savedKey)
  } catch {
    throw new Error(
      "The pbs/ssh-host-key field in 1Password is empty or not one public key line (ssh-ed25519 AAAA...). Read the key at the PBS VM's console and save it first, see the README.",
    )
  }
  const ip = await read("pbs/ip")
  const username = await read("pbs/username")
  const password = await configurationApi.get("pbs/password")

  await withPinnedPasswordLogin(`${username}@${ip}`, hostKey, (sshVars) =>
    play({
      ip,
      vars: { ...sshVars, ansible_user: username },
      secretVars: { ansible_password: password },
    }),
  )
}

export { reader, withPbsLogin }
