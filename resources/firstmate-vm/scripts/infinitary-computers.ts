import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { withGuest } from "./guest"

/**
 * Installs the sender behind the Infinitary computers dashboard on the running guest and
 * changes nothing else, so it needs none of the secrets or the safe window of `deploy`.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await withGuest(configurationApi, async (guest) => {
    await runPlaybook(
      path.join(
        __dirname,
        "..",
        "src",
        "deployment",
        "infinitary-computers.yml",
      ),
      [guest.host],
      guest.guestVars,
    )
  })
}

export default run
