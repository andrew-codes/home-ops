import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/**
 * Reads a configuration value the script cannot run without. An empty or
 * missing value stops the script here, naming the key, instead of running a
 * playbook against no host or handing Terraform an empty field.
 */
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
  return value
}

/**
 * Reads a value that may not exist yet. A missing item and an empty field are
 * the same thing here: no value.
 */
const readOptional = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
): Promise<string> => {
  try {
    const value: unknown = await configurationApi.get(name)
    return typeof value === "string" ? value.trim() : ""
  } catch {
    return ""
  }
}

export { readOptional, requireConfig }
