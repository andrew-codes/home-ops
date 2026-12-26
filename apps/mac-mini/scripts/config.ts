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

// The 1Password vault the Mac's values come from when OP_VAULT is not set (deploy.sh sets the same name).
const defaultOnePasswordVault = "home-ops"

export { defaultOnePasswordVault, requireValue }
