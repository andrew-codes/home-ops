import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { withGuest } from "./guest"

/**
 * Raises the kernel limits of the running guest (the inotify instances per user) and
 * changes nothing else, so it needs none of the secrets or the safe window of `deploy`.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await withGuest(configurationApi, async (guest) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "kernel-limits.yml"),
      [guest.host],
      guest.guestVars,
    )
  })
}

export default run
