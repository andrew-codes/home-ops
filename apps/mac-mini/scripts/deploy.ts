import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { requireValue } from "./config"
import path from "node:path"
import { devtoolsGate, tailnetJoined, withHost, xcodeArchive } from "./host"
import { runPlaybook } from "./playbook"

/**
 * Sets up the Mac mini over SSH as its admin account: the sudoers file, settings, Xcode
 * command line tools, devtools (which brings Homebrew and Infinitary), Homebrew's tools for the
 * admin account's builds, Screen Sharing, Tailscale, automatic login, the build tools of crew tasks and what Unreal
 * Engine needs. Every task is safe to re-run. scripts/deploy.sh starts it.
 *
 * The admin password goes to the play among runPlaybook's secrets, and is sudo's password until
 * the sudoers file exists, and softwareupdate's. Skip devtools with `--devtools=false`.
 */
const deploy = async (
  configurationApi: ConfigurationApi<Configuration>,
  options: Record<string, unknown>,
  password: string | undefined,
): Promise<void> => {
  if (!password) {
    logger.info(
      "No admin password was given (MAC_RUNNER_PASSWORD), so the play relies on the passwordless sudo an earlier deploy set up.",
    )
  }

  const archive = xcodeArchive(options)
  await withHost(configurationApi, options, async (host) => {
    // The Tailscale key is read from 1Password only while the Mac is not on the tailnet.
    const joined = await tailnetJoined(host)
    const tailnetSecrets: Record<string, string> = joined
      ? {}
      : {
          tailscale_auth_key: await requireValue(
            configurationApi,
            "tailscale/auth-key",
            undefined,
          ),
        }
    return runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
      host.ip,
      { ...host.hostVars, ...devtoolsGate(options), ...archive },
      {
        ...host.secretVars,
        ...tailnetSecrets,
        ...(password
          ? { ansible_become_password: password, admin_password: password }
          : {}),
      },
    )
  })

  logger.info(
    "Deploy finished. Run `yarn nx run mac-mini:verify` for PASS/FAIL. Add the Mac to Infinitary from Settings once verify passes; deploy never joins it.",
  )
}

export default deploy
