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
 * The account password: the environment first, because the app's Secrets hands a
 * secret to a program that way, then 1Password. Never required: once the
 * sudoers file the deploy writes is in place, sudo asks for nothing, and the
 * play stops by itself when sudo does ask and there is no password. Nothing
 * about the value is logged.
 */
const optionalPassword = async (
  configurationApi: ConfigurationApi<Configuration>,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> => {
  const fromEnvironment = environment.MAC_RUNNER_PASSWORD
  if (fromEnvironment !== undefined && fromEnvironment !== "") {
    return fromEnvironment
  }
  try {
    const value: unknown = await configurationApi.get("mac-runner/password")
    return typeof value === "string" && value !== "" ? value : undefined
  } catch {
    return undefined
  }
}

export { optionalPassword, requireValue }
