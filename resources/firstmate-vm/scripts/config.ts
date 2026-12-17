import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/**
 * Reads a configuration value the script cannot run without. An empty or
 * missing value stops the script here, naming the key and never the value,
 * instead of running a playbook against no host or handing Terraform an empty
 * field.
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
 * Reads a configuration value the script can run without. A value that is
 * missing, empty or unreadable gives `undefined`, so the caller decides whether
 * that matters (the play fails only when it needs the value). Nothing about the
 * value is logged.
 */
const optionalConfig = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
): Promise<string | undefined> => {
  try {
    const value: unknown = await configurationApi.get(name)
    return typeof value === "string" && value.trim() !== ""
      ? value.trim()
      : undefined
  } catch {
    return undefined
  }
}

// What `op read` says about an item that has no such field.
const absentField =
  /does not have a field|isn't a field|could not find (the )?field/

/**
 * Reads an optional value whose emptiness takes something away. `undefined`
 * means the field is known to be empty or absent; a read that fails any other
 * way stops the script, so an outage is never taken for an emptied field.
 */
const removableConfig = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: keyof Configuration,
): Promise<string | undefined> => {
  let value: unknown
  try {
    value = await configurationApi.get(name)
  } catch (error) {
    if (error instanceof Error && absentField.test(error.message)) {
      return undefined
    }
    throw new Error(
      `Configuration value "${String(name)}" could not be read from 1Password, so nothing was changed. ${error instanceof Error ? error.message : "1Password gave no reason."} Fix that and run the script again; if the item has no such field on purpose, add the field and leave it empty.`,
    )
  }
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined
}

export { optionalConfig, removableConfig, requireConfig }
