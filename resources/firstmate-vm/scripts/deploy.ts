import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { optionalConfig, requireConfig } from "./config"
import { devtoolsGate, withGuest } from "./guest"
import { assertIpv4 } from "./vm"

/**
 * Sets up the guest over SSH as the admin user: guest agent, the admin account
 * (key and password hash), Tailscale, the desktop, Infinitary and the personal-profile
 * devtools (skip it with `--devtools=false`). Every task is safe to re-run.
 *
 * The password (and the Tailscale auth key, when 1Password has one) goes to the playbook through a private file
 * (`runPlaybook`'s `secretVars`, mode 0600, removed afterwards), never on a
 * command line. The play hashes the password on the guest from stdin and gives
 * the key to `tailscale up` from a 0600 file it removes. The TrueNAS login for
 * the Home Assistant config share (`firstmate-vm/truenas-username` and
 * `firstmate-vm/truenas`) takes the same path and the play keeps it in a root-only
 * file on the guest, so it is only needed the first time. The other values are
 * not secrets.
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

  // Only needed while the node is not on the tailnet yet; the play fails with a
  // message when it has to join and this is empty. A connected node never uses it.
  const tailscaleAuthKey = await optionalConfig(
    configurationApi,
    "firstmate-vm/tailscale-auth-key",
  )

  const truenasIp = assertIpv4(
    await requireConfig(configurationApi, "truenas/ip"),
    "truenas/ip",
  )

  // Optional like the Tailscale key: a guest that already holds its credentials
  // file needs neither, and the play stops by itself when it has neither.
  const truenasUsername = await optionalConfig(
    configurationApi,
    "firstmate-vm/truenas-username",
  )
  const truenasPassword = await optionalConfig(
    configurationApi,
    "firstmate-vm/truenas",
  )
  if (Boolean(truenasUsername) !== Boolean(truenasPassword)) {
    const missing = truenasUsername
      ? "firstmate-vm/truenas"
      : "firstmate-vm/truenas-username"
    logger.warn(
      `${missing} is empty or not set in 1Password, so the Home Assistant share login is not sent; the guest keeps the login it has, or the play stops asking for both fields.`,
    )
  }

  await withGuest(configurationApi, async (guest) => {
    await runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
      [guest.ip],
      {
        ...guest.connectionVars,
        ...devtoolsGate(options),
        truenas_ip: truenasIp,
      },
      undefined,
      {
        ...guest.secretVars,
        admin_password: password,
        ...(tailscaleAuthKey ? { tailscale_auth_key: tailscaleAuthKey } : {}),
        ...(truenasUsername && truenasPassword
          ? {
              truenas_smb_username: truenasUsername,
              truenas_smb_password: truenasPassword,
            }
          : {}),
      },
    )
  })

  logger.info(
    "Deploy finished. Run `nx run firstmate-vm:verify` for PASS/FAIL, then see the README for what is left to do by hand (secrets in ~/.env, twg login, Infinitary sign-in).",
  )
}

export default run
