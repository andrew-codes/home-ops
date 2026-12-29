import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import * as terraform from "@ha/terraform"
import path from "path"
import { trustNodeCertificates } from "./node-certificates"
import { plannedChanges } from "./plan-check"
import { assertVmState } from "./state"
import { provisionDir, terraformSettings, vmGuestId } from "./vm"

/**
 * The plan of `vm-plan`, which fails unless it changes nothing, the storage NIC included. It
 * names what would change but prints no value: the plan holds keys and passwords. Run by the job
 * `k8s-main:vm-no-change`. It sends the Proxmox administrator password only to an API whose
 * certificate it has verified, which `vm-plan` does not do.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const { terraformVars } = await terraformSettings(configurationApi, {
    installKeys: false,
  })
  const dataDir = path.join(__dirname, "..", ".terraform")
  await assertVmState(provisionDir, dataDir, vmGuestId(terraformVars))
  // The saved plan holds passwords, and a killed job skips the removal @ha/terraform makes. A
  // job's checkout goes with the run however it ends, so the plan is saved inside it.
  process.env.TMPDIR = dataDir
  await trustNodeCertificates(configurationApi, dataDir)
  const planned = plannedChanges(
    await terraform.plan(
      { ...terraformVars, pmTlsInsecure: false },
      provisionDir,
      dataDir,
    ),
  )
  planned.forEach((line) => logger.error(`FAIL - ${line}`))
  if (planned.length > 0) {
    throw new Error("The plan is not empty. Nothing was changed.")
  }
  logger.info("PASS - the plan changes nothing")
}

export default run
