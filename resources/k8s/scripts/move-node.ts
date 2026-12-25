import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { provisionDir, vmSettings } from "./vm"

type MoveMode = "plan" | "backup" | "move"

/**
 * Runs src/provision/move-node.yml on pve-next in one mode. `plan` changes nothing, `backup`
 * only takes and reads back a backup, and `move` stops, copies and starts the VM on
 * pve-node-2 once the checks pass. Each mode is its own nx target (see project.json).
 */
const runMove = async (
  configurationApi: ConfigurationApi<Configuration>,
  mode: MoveMode,
): Promise<void> => {
  const { pveNextHost } = await vmSettings(configurationApi, {
    installKeys: false,
  })
  await runPlaybook(path.join(provisionDir, "move-node.yml"), [pveNextHost], {
    move_mode: mode,
  })
}

export default runMove
