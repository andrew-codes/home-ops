import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

import { storageVars } from "./storage-vars"

/**
 * Read-only PASS/FAIL check of the NAS half of the storage network: the NIC and
 * its address, its link (needs the cable), the portal and target limits for the
 * chosen TRUENAS_ISCSI_PATH, and the sessions by the address they log in from.
 * It logs in to the NAS, so the captain runs it, not an agent.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  logger.info("Verifying the NAS storage network")
  const truenas = await savedHost(configurationApi, "truenas")
  const truenasUsername = await configurationApi.get("truenas/username")
  const observabilityHost = await configurationApi.get("k8s/ip")
  // Holds the storage guard's start-up script. Without it only the guard's check
  // fails, so the other checks still run.
  const healthDir = await configurationApi
    .get("truenas/health-dir")
    .catch(() => "")

  await runPlaybook(
    path.join(__dirname, "..", "src", "deploy", "storage-verify.yml"),
    [truenas],
    {
      ansible_user: truenasUsername,
      observability_host: observabilityHost,
      health_dir: healthDir,
      truenas_iscsi_portal_ip: truenas.address,
      ...storageVars(process.env),
    },
  )
}

export default run
