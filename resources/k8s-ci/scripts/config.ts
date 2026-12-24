import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/**
 * Reads a configuration value the script cannot run without. An empty or missing
 * value stops the script here, naming the key and never the value. A password may
 * begin or end with a space, so `verbatim` keeps the value as saved.
 */
const requireConfig = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
  { verbatim = false }: { verbatim?: boolean } = {},
): Promise<string> => {
  const value: unknown = await configurationApi.get(name)
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `Configuration value "${String(name)}" is empty or not set. Add it to 1Password (vault OP_VAULT) before running this script.`,
    )
  }
  return verbatim ? value : value.trim()
}

export { requireConfig }
