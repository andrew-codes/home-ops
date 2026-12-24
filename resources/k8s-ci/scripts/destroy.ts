import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import { kubeconfigPath, provisionDir, terraformDataDir } from "./paths"
import { loadSettings, terraformVars } from "./settings"
import { assertOwnState } from "./state"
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
    // The plan refreshes each resource, so `before` is what Proxmox holds under
    // the id now, which may no longer be what the state was read with.
    const others = (plan.resource_changes ?? []).filter(
      ({ address, change }) =>
        !change.actions.every((action) => action === "no-op") &&
        !(
          address === "proxmox_vm_qemu.k8s_ci" &&
          change.actions.join() === "delete" &&
          String(change.before?.vmid) === vmId &&
          change.before?.name === vmName
        ),
    )
    if (others.length > 0) {
      throw new Error(
        `The destroy plan reaches more than the ${vmName} VM (${vmId}): ${others.map(({ address }) => address).join(", ")}. Nothing was destroyed.`,
      )
    }
    await terraform.applyPlan(plan, vars, provisionDir, terraformDataDir)
    logger.info("The CI VM is destroyed.")
  } else {
    logger.info("The k8s-ci state holds no VM, so there is nothing to destroy.")
  }
  await fs.rm(kubeconfigPath, { force: true })
}

export default run
