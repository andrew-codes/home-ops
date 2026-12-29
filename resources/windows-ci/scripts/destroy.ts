import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import {
  assertPlanDestroysOnly,
  readOwnState,
} from "../../k8s-ci/scripts/state"
import { provisionDir, resetDir, terraformDataDir } from "./paths"
import { loadApi, loadNode, terraformVars } from "./settings"
import { network, ownVm, vmName } from "./vm"

/**
 * Removes the reset service and the node filter, destroys the CI VM with its snapshots,
 * then removes what else provision made: the answer disc a stopped run may have left
 * and the VM's SSH host key on this computer.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { holdsVm } = await readOwnState(provisionDir, terraformDataDir, ownVm)
  const node = await loadNode(configurationApi)
  // Before the VM goes: the service would otherwise go on rolling back and starting it.
  const removeReset = () =>
    runPlaybook(path.join(resetDir, "remove.yml"), {
      playChecks: [node.nodeHost],
    })
  if (holdsVm) {
    const settings = { ...node, ...(await loadApi(configurationApi)) }
    // Terraform wants every variable set; a destroy takes the disk's storage from the state.
    const vars = terraformVars(settings, "unused", false)
    const plan = await terraform.plan(vars, provisionDir, terraformDataDir, {
      destroy: true,
    })
    assertPlanDestroysOnly(plan, "proxmox_vm_qemu.windows_ci", ownVm)
    await removeReset()
    await terraform.applyPlan(plan, vars, provisionDir, terraformDataDir)
    logger.info(`The ${vmName} VM is destroyed.`)
  } else {
    await removeReset()
    logger.info(
      `The ${vmName} state holds no VM, so there is nothing to destroy.`,
    )
  }
  await runPlaybook(
    path.join(provisionDir, "cleanup.yml"),
    { playChecks: [node.nodeHost] },
    {
      guest_ip: network.address,
    },
  )
}

export default run
