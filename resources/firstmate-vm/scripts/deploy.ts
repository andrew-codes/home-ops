import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { requireConfig } from "./config"
import { devtoolsGate, withGuest } from "./guest"

/**
 * Sets up the guest over SSH as the admin user: guest agent, the admin account
 * (key and password hash), the desktop, Infinitary and the personal-profile
 * devtools (skip it with `--devtools=false`). Every task is safe to re-run.
 *
 * The password goes to the playbook through a private file
 * (`runPlaybook`'s `secretVars`, mode 0600, removed afterwards), never on a
 * command line, and the play hashes it on the guest from stdin. The other
 * values are not secrets.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const password = await requireConfig(
    configurationApi,
    "firstmate-vm/password",
  )

  await withGuest(configurationApi, async (guest) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
      [guest.ip],
      { ...guest.connectionVars, ...devtoolsGate(options) },
      undefined,
      { admin_password: password },
    )
  })

  logger.info(
    "Deploy finished. Run `nx run firstmate-vm:verify` for PASS/FAIL, then see the README for what is left to do by hand (secrets in ~/.env, twg login, Infinitary sign-in).",
  )
}

export default run
