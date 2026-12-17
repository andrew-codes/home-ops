import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import { requireConfig } from "./config"
import { provisionDir, terraformDataDir, terraformVars } from "./terraform-vars"

/**
 * Shows what `provision` would change in Proxmox and changes nothing: it only runs
 * `terraform plan`, which reads the shared state and the Proxmox API. It does not run
 * pve-prepare and does not read the Windows password.
 *
 * It plans the finished VM (install media detached, as after `finish-install`). A plan
 * that says create, delete or replace means the state does not hold this VM.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const pveHost = await requireConfig(configurationApi, "pve-next/host")
  const pmPassword = await requireConfig(configurationApi, "pve-next/password")

  const result = await terraform.plan(
    terraformVars(pveHost, pmPassword, false),
    provisionDir,
    terraformDataDir,
  )
  const changes = result.resource_changes ?? []
  if (changes.length === 0) {
    logger.info("Terraform plan: no resource changes")
  }
  for (const { address, change } of changes) {
    logger.info(`Terraform plan: ${address} ${change.actions.join(",")}`)
  }
  logger.info("Nothing was changed.")
}

export default run
