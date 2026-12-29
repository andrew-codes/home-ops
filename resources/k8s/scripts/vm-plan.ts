import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { checkPlan } from "./plan-check"
import { assertVmState } from "./state"
import { provisionDir, terraformSettings, vmGuestId } from "./vm"

/**
 * Shows what Terraform would change on the k8s-main VM and checks that it is the storage
 * NIC and nothing else. Changes nothing: it plans and prints. It stops before planning
 * unless the Terraform state holds the VM (state.ts). Unlike `provision`, it does not run the pve-prepare or deploy
 * playbooks, which reset kubeadm. Apply with `vm-apply`.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { terraformVars } = await terraformSettings(configurationApi, {
    installKeys: false,
  })
  const dataDir = path.join(__dirname, "..", ".terraform")
  await assertVmState(provisionDir, dataDir, vmGuestId(terraformVars))
  const plan = await terraform.plan(terraformVars, provisionDir, dataDir)
  const verdict = checkPlan(plan)
  verdict.summary.forEach((line) => logger.info(line))
  verdict.problems.forEach((line) => logger.error(`FAIL - ${line}`))
  if (!verdict.ok) {
    throw new Error(
      `${verdict.problems.length} problem(s) in the plan. Nothing was changed.`,
    )
  }
  logger.info("PASS - the plan changes nothing but the storage NIC")
}

export default run
