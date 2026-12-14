import { logger } from "@ha/logger"
import type { TerraformPlan } from "@ha/terraform"

/** Logs one line per resource change: the address and its actions. */
const logPlan = (plan: TerraformPlan): void => {
  const changes = plan.resource_changes ?? []
  if (changes.length === 0) {
    logger.info("Terraform plan: no resource changes")
    return
  }
  for (const { address, change } of changes) {
    logger.info(`Terraform plan: ${address} ${change.actions.join(",")}`)
  }
}

/** Addresses of resources the plan would delete or replace. */
const destructiveAddresses = (plan: TerraformPlan): string[] =>
  (plan.resource_changes ?? [])
    .filter(({ change }) => change.actions.includes("delete"))
    .map(({ address }) => address)

export { destructiveAddresses, logPlan }
