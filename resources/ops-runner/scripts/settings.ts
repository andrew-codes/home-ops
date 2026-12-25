import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/** Reads a value the script cannot run without, naming only its key. */
const requireConfig = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
): Promise<string> => {
  const value: unknown = await configurationApi.get(name)
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Configuration value "${String(name)}" is empty or not set. Add it to 1Password (vault OP_VAULT) before running this script.`,
    )
  }
  return value.trim()
}

/**
 * A requester's public key, or undefined when its computer is not onboarded:
 * an empty field removes the computer. A field that cannot be read stops the
 * run, so an outage never looks like a removal.
 */
const requesterKey = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
): Promise<string | undefined> => {
  const value: unknown = await configurationApi.get(name)
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined
}

export { requesterKey, requireConfig }
