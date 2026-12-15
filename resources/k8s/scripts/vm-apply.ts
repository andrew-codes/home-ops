import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { checkPlan } from "./plan-check"
import { provisionDir, vmSettings } from "./vm"

/**
 * Adds the storage NIC to the running k8s-main VM and nothing else. It plans, refuses any
 * plan that is more than the NIC (see plan-check.ts), and applies that exact saved plan.
 * It never runs the pve-prepare, provision or deploy playbooks, so kubeadm is not reset.
 * Needs no cable. The Terraform state of the VM has to be on this machine. Not from an
 * agent session: it changes the live VM.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { terraformVars } = await vmSettings(configurationApi, {
    installKeys: false,
  })
  const dataDir = path.join(__dirname, "..", ".terraform")
  const plan = await terraform.plan(terraformVars, provisionDir, dataDir)
  const verdict = checkPlan(plan)
  verdict.summary.forEach((line) => logger.info(line))
  verdict.problems.forEach((line) => logger.error(`FAIL - ${line}`))
  if (!verdict.ok) {
    throw new Error(
      `${verdict.problems.length} problem(s) in the plan. Nothing was changed.`,
    )
  }
  if (
    plan.resource_changes?.every((c) => c.change.actions.join() === "no-op")
  ) {
    logger.info("Nothing to apply.")
    return
  }
  await terraform.applyPlan(terraformVars, provisionDir, dataDir)
  logger.info(
    "The VM has its storage NIC. Next: nx run resource-k8s:storage-network",
  )
}

export default run
