import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/**
 * Reads a value the script cannot run without, from the target's option first
 * (an address is not secret, so it may be a command line option) and then from
 * 1Password. An empty value stops the script here, naming the key and never the
 * value.
 */
const requireValue = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
  fromOption: string | undefined,
): Promise<string> => {
  if (fromOption !== undefined && fromOption.trim() !== "") {
    return fromOption.trim()
  }
  const value: unknown = await configurationApi.get(name)
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Configuration value "${String(name)}" is empty or not set. Add it to 1Password (vault OP_VAULT), or pass it as an option of the Nx target.`,
    )
  }
  return value.trim()
}

/**
 * The account password, from the environment the app's Secrets fills when it
 * hands a secret to a program, taken out of that environment as it is read so
 * that no program the script starts (op, ssh, its master, the key tools,
 * ansible-playbook) inherits it. Never required: once the sudoers file the
 * deploy writes is in place, sudo asks for nothing, and the play stops by itself
 * when sudo does ask and there is no password. 1Password is not a source.
 * Nothing about the value is logged.
 */
const takePassword = (
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined => {
  const value = environment.MAC_RUNNER_PASSWORD
  delete environment.MAC_RUNNER_PASSWORD
  return value !== undefined && value !== "" ? value : undefined
}

export { requireValue, takePassword }
