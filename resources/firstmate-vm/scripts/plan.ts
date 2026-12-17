import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { logPlan } from "./plan-summary"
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
  await assertOwnState(provisionDir, terraformDataDir)
  const settings = await loadProvisionSettings(configurationApi)

  const result = await terraform.plan(
    terraformVars(settings),
    provisionDir,
    terraformDataDir,
  )
  logPlan(result)
  logger.info(
    "Nothing was changed. `nx run firstmate-vm:provision` prepares the host and applies this plan.",
  )
}

export default run
