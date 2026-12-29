import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { removableConfig } from "./config"
import { devtoolsGate, withGuest } from "./guest"
import { phoneUnlockKey } from "./keyring"

/**
 * Check of the guest: PASS or FAIL for each item, a non-zero exit when any fails.
 * Its only write is one probe file, created and removed in the Home Assistant
 * share's .git. It does not read the admin password or the keyring password.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const phoneKeyField = await removableConfig(
    configurationApi,
    "firstmate-vm/phone-unlock-key",
  )

  await withGuest(configurationApi, async (guest) => {
    const phoneKey =
      phoneKeyField && phoneUnlockKey(phoneKeyField, guest.operatorKeys)
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "verify.yml"),
      [guest.host],
      { ...guest.guestVars, ...devtoolsGate(options) },
      undefined,
      {
        ...guest.secretVars,
        ...(phoneKey ? { phone_unlock_key: phoneKey } : {}),
      },
    )
  })
}

export default run
