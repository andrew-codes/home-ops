import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { optionalPassword } from "./config"
import { devtoolsGate, withHost } from "./host"

/**
 * Sets up the Mac mini over SSH as its admin account: the temporary sudoers
 * file, settings, the CI user, Xcode command line tools, devtools (which brings
 * Homebrew and Infinitary), the CI tools and Screen Sharing. Every task is safe to re-run.
 *
 * The admin password goes to the play through `runPlaybook`'s `secretVars`, in
 * ansible-playbook's environment rather than a file or a command line, and is
 * used only as sudo's password until the sudoers file exists. Skip devtools
 * with `--devtools=false`.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const password = await optionalPassword(configurationApi)
  if (!password) {
    logger.info(
      "No admin password was given (MAC_RUNNER_PASSWORD or mac-runner/password), so the play relies on the passwordless sudo an earlier deploy set up.",
    )
  }

  await withHost(configurationApi, options, async (host) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
      [host.ip],
      { ...host.hostVars, ...devtoolsGate(options) },
      undefined,
      {
        ...host.secretVars,
        ...(password
          ? { ansible_become_password: password, admin_password: password }
          : {}),
      },
    )
  })

  logger.info(
    "Deploy finished. Run `nx run mac-runner:verify` for PASS/FAIL. Add the Mac to Infinitary from Settings once verify passes; deploy never joins it.",
  )
}

export default run
