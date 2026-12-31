import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

type LicenseBackupOptions = { mode?: string }

/**
 * Makes the license database backup's dataset, NFS share and Backblaze sync
 * task on TrueNAS (src/deploy/license-backup.yml), and nothing else.
 *
 * mode "check" (nx run truenas:license-backup-check) writes nothing and prints
 * what would change. mode "apply" (nx run truenas:license-backup) prints the
 * same, then creates what is missing.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: LicenseBackupOptions = {},
): Promise<void> => {
  const mode = options.mode ?? "check"
  if (mode !== "check" && mode !== "apply") {
    throw new Error(`Unknown mode "${mode}"; use "check" or "apply".`)
  }
  logger.info(`TrueNAS license database backup, mode ${mode}`)

  const truenas = await savedHost(configurationApi, "truenas")
  const truenasUsername = await configurationApi.get("truenas/username")
  const observabilityHost = await configurationApi.get("k8s/ip")
  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "license-backup.yml",
  )
  await runPlaybook(playbook, [truenas], {
    ansible_user: truenasUsername,
    observability_host: observabilityHost,
    truenas_license_backup_apply: mode === "apply",
  })
}

export default run
