import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import { optionalConfig, removableConfig, requireConfig } from "./config"
import { devtoolsGate, withGuest } from "./guest"
import { phoneUnlockKey } from "./keyring"
import { assertIpv4 } from "./vm"

/**
 * Sets up the guest over SSH as the admin user: guest agent, the admin account
 * (key and password hash), Tailscale, the desktop, Infinitary and the personal-profile
 * devtools (skip it with `--devtools=false`). Every task is safe to re-run.
 *
 * The password goes to the playbook through `runPlaybook`'s `secretVars`, in
 * ansible-playbook's environment rather than a file, never on a command line. The
 * play hashes it on the guest from stdin, in pipelined tasks, so Ansible does not
 * write it to its temporary files either. The TrueNAS login for the Home Assistant config
 * share (`firstmate-vm/truenas-username` and `firstmate-vm/truenas`) also goes through
 * `secretVars`, and a pipelined `secret_file` task writes it to a root-only file on the
 * guest, so it reaches no temporary file of Ansible's either and is only needed the
 * first time. The Tailscale auth key goes in an environment variable of its own;
 * src/deployment/tasks/tailscale.yml says how it reaches Tailscale from there. The
 * other values are not secrets. The public key in `firstmate-vm/phone-unlock-key` may only run
 * unlock-keyring; the keyring password is never read here. gcx's read-only Grafana token
 * (`firstmate-vm/grafana-token`) goes the password's way and ends in the guest's keyring.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  if (options?.only === "op") {
    await withGuest(
      configurationApi,
      (guest) =>
        runPlaybook(
          path.join(__dirname, "..", "src", "deployment", "op.yml"),
          [guest.host],
          guest.guestVars,
        ),
      { observability: false, existingSshOnly: true },
    )
    return
  }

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

  // Optional: until the phone's button exists there is no key, and an emptied field takes
  // the phone's access away again. A field that cannot be read stops the deploy instead.
  const phoneKeyField = await removableConfig(
    configurationApi,
    "firstmate-vm/phone-unlock-key",
  )

  // Optional: without it the guest's keyring keeps the token it has, if any.
  const grafanaToken = await optionalConfig(
    configurationApi,
    "firstmate-vm/grafana-token",
  )
  if (!grafanaToken) {
    logger.info(
      "firstmate-vm/grafana-token is empty or not set in 1Password, so no Grafana token is sent; gcx on the guest keeps the one it has, or has none after a restart.",
    )
  }

  await withGuest(configurationApi, async (guest) => {
    // An environment variable, which the play reads with lookup('env', ...): the
    // command line is visible in the process list, and a file stays behind when the run
    // is killed. It is set for this call only, because shelljs writes the whole
    // environment to a temporary file whenever it runs a command synchronously. Without
    // a key in 1Password it is empty, so the play never uses one from the caller's shell.
    process.env.TAILSCALE_AUTH_KEY = tailscaleAuthKey ?? ""
    try {
      const phoneKey =
        phoneKeyField && phoneUnlockKey(phoneKeyField, guest.operatorKeys)
      await runPlaybook(
        path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
        [guest.host],
        {
          ...guest.guestVars,
          ...devtoolsGate(options),
          truenas_ip: truenasIp,
        },
        undefined,
        {
          ...guest.secretVars,
          admin_password: password,
          ...(phoneKey ? { phone_unlock_key: phoneKey } : {}),
          ...(grafanaToken ? { grafana_token: grafanaToken } : {}),
          ...(truenasUsername && truenasPassword
            ? {
                truenas_smb_username: truenasUsername,
                truenas_smb_password: truenasPassword,
              }
            : {}),
        },
      )
    } finally {
      delete process.env.TAILSCALE_AUTH_KEY
    }
  })

  logger.info(
    "Deploy finished. Run `yarn nx run firstmate-vm:verify` for PASS/FAIL, then see the README for what is left to do by hand (secrets in ~/.env, twg login, Infinitary sign-in).",
  )
  if (!phoneKeyField) {
    logger.warn(
      "No phone key is set in 1Password (firstmate-vm/phone-unlock-key is empty or missing). Deploy removed any previously deployed phone key from the guest.",
    )
  }
}

export default run
