import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { withGuest } from "./guest"

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  await withGuest(configurationApi, async (guest) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "tailscale-update.yml"),
      [guest.host],
      guest.guestVars,
    )
  })
}

export default run
