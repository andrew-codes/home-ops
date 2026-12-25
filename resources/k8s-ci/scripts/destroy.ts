import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import { kubeconfigPath, provisionDir, terraformDataDir } from "./paths"
import { loadSettings, terraformVars } from "./settings"
import { assertOwnState, assertPlanDestroysOnly, ownVm } from "./state"
import { vmId, vmName } from "./vm"

/**
 * Destroys the CI VM and removes its kubeconfig. Only what this project's state
 * holds can be destroyed, and assertOwnState limits that to the CI VM. The
 * template and the snippet stay on the node for the next provision.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { holdsVm } = await assertOwnState(provisionDir, terraformDataDir)
  if (holdsVm) {
    const settings = await loadSettings(configurationApi)
    // Terraform wants every variable set; a destroy takes the disk's storage from the state.
    const vars = terraformVars(settings, "unused")
    const plan = await terraform.plan(vars, provisionDir, terraformDataDir, {
      destroy: true,
    })
    assertPlanDestroysOnly(plan, "proxmox_vm_qemu.k8s_ci", ownVm)
    await terraform.applyPlan(plan, vars, provisionDir, terraformDataDir)
    logger.info("The CI VM is destroyed.")
  } else {
    logger.info("The k8s-ci state holds no VM, so there is nothing to destroy.")
  }
  await fs.rm(kubeconfigPath, { force: true })
}

export default run
