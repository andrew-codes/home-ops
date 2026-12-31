import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost } from "@ha/ssh-public-keys"
import path from "path"

type UpgradeOptions = { mode?: string }

/**
 * Upgrades the TrueNAS host through its middleware update API.
 *
 * mode "check" (nx run truenas:upgrade-check) runs the read-only pre-checks.
 * mode "upgrade" (nx run truenas:upgrade) also backs up the configuration,
 * runs update.run, reboots and runs the post-checks. Both are no-ops once the
 * host is on the target version. Uses the same 1Password values as deploy:
 * truenas/ip, truenas/username and truenas/health-dir (the config backup goes
 * to <health-dir>/upgrade-backups).
 *
 * mode "postcheck" (nx run truenas:upgrade-postcheck) runs only the read-only
 * post-checks against a host that is already upgraded.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: UpgradeOptions = {},
): Promise<void> => {
  const mode = options.mode ?? "check"
  if (mode !== "check" && mode !== "upgrade" && mode !== "postcheck") {
    throw new Error(
      `Unknown mode "${mode}"; use "check", "upgrade" or "postcheck".`,
    )
  }
  logger.info(`TrueNAS upgrade, mode ${mode}`)

  const truenas = await savedHost(configurationApi, "truenas")
  const truenasUsername = await configurationApi.get("truenas/username")
  const healthDir = await configurationApi.get("truenas/health-dir")

  const playbook = path.join(__dirname, "..", "src", "upgrade", "index.yml")
  await runPlaybook(playbook, [truenas], {
    ansible_user: truenasUsername,
    truenas_upgrade_mode: mode,
    truenas_upgrade_backup_dir: `${healthDir.replace(/\/+$/, "")}/upgrade-backups`,
  })
}

export default run
