import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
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

  const truenasIp = await configurationApi.get("truenas/ip")
  const truenasUsername = await configurationApi.get("truenas/username")
  const observabilityHost = await configurationApi.get("k8s/ip")
  // The bucket truenas:deploy would use; without the field, the vars file's.
  const bucket = await configurationApi
    .get("truenas/b2-bucket")
    .catch(() => undefined)

  const playbook = path.join(
    __dirname,
    "..",
    "src",
    "deploy",
    "license-backup.yml",
  )
  await runPlaybook(playbook, [truenasIp], {
    ansible_user: truenasUsername,
    observability_host: observabilityHost,
    truenas_license_backup_apply: mode === "apply",
    ...(bucket ? { truenas_cloudsync_bucket: bucket } : {}),
  })
}

export default run
