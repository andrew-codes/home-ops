import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { droppedPlanReason, logPlan } from "./plan-summary"
import { planVm } from "./plan-vm"
import { assertOwnState } from "./state"
import { loadProvisionSettings, terraformVars } from "./settings"

const provisionDir = path.join(__dirname, "..", "src", "provision")
const terraformDataDir = path.join(__dirname, "..", ".terraform")

/**
 * Shows what `provision` would change in Proxmox and changes nothing: it only
 * runs `terraform plan`, which reads the API. It does not run pve-prepare (that
 * writes a snippet to the host) and does not read the admin password.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { holdsVm } = await assertOwnState(provisionDir, terraformDataDir)
  const settings = await loadProvisionSettings(configurationApi)

  const { plan: result } = await planVm(
    terraformVars(settings),
    holdsVm,
    provisionDir,
    terraformDataDir,
  )
  logPlan(result)
  const dropped = droppedPlanReason(result)
  if (dropped) {
    logger.warn(
      `Nothing was changed, and \`yarn nx run firstmate-vm:provision\` would stop and send nothing to Proxmox. ${dropped}`,
    )
    return
  }
  logger.info(
    "Nothing was changed. `yarn nx run firstmate-vm:provision` prepares the host and applies this plan.",
  )
}

export default run
