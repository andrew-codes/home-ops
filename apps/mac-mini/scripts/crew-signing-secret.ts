import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

const readCrewSigningKey = async (
  api: ConfigurationApi<Configuration>,
): Promise<string> => {
  try {
    const value: unknown = await api.get("mac-mini-crew-signing/private-key")
    if (typeof value !== "string")
      throw new Error("Invalid signing field value")
    return value.trim()
  } catch (error) {
    if (
      error instanceof Error &&
      (/does not have a field|isn't a field|could not find (the )?field/i.test(
        error.message,
      ) ||
        /"mac-mini-crew-signing" isn't an item/i.test(error.message))
    ) {
      return ""
    }
    throw new Error(
      "The Mac mini crew signing field could not be read from 1Password; signing was not changed.",
    )
  }
}

export { readCrewSigningKey }
