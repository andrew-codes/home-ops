import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import {
  jobLogin,
  parseSshPublicKeys,
  savedHost,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import type { MachineHost } from "@ha/ssh-public-keys"
import { readOptional, requireConfig } from "./config"
import { ensureSshServer } from "./enable-ssh"
import { canLogin, waitForPort } from "./ssh-probe"

/**
 * Sets up the Windows guest after the unattended install. Ansible reaches it
 * over the OpenSSH server the first-logon script installed, with the operator's
 * keys `windows-dev/public` (its private half stays in the SSH agent, 1Password's, and
 * is matched by the public half). The transport lives here, not in
 * the playbook. The Windows password goes to the play only for autologon,
 * through runPlaybook's `secretVars`, which ansible-playbook gets in its environment
 * rather than from a file; nothing here elevates.
 *
 * Before the play, a read-only login probe checks that SSH works. When it does
 * not (no server yet, a first logon that did not finish, a missing key), the
 * idempotent enable-ssh step runs through the Proxmox guest agent first and saves the
 * guest's host key, which a new SSH server makes. Then deploy waits a bounded time for
 * port 22. A working guest is not touched, and one that presents another host key than the
 * saved one stops the deploy: enable-ssh never runs for that.
 *
 * With `only: "infinitary"` or `only: "tailscale"` (the `deploy-infinitary` and
 * `deploy-tailscale` targets) only those steps run.
 * `deploy-op`, `deploy-trim` and `verify` use the existing SSH server without repairing it,
 * and never restart Windows. They need neither the Windows password nor any of the other
 * deploy secrets.
 *
 * The crew's commit-signing key (`windows-dev/crew-signing-key`), which the Infinitary
 * steps restore on the guest, goes the same way as the password. The Tailscale auth key
 * (shared with apps/tailscale) goes in the environment too, in its own variable; a guest
 * already on the tailnet needs none. So a killed deploy leaves no file with any of them.
 */
const sshWaitMs = 120_000
// The targets that run one playbook over the SSH server already there, without repairing it.
const existingSshOnly: unknown[] = ["op", "trim", "verify"]

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options?: Record<string, unknown>,
): Promise<void> => {
  const only = options?.only
  // An unknown value must not fall through to the whole deploy, which may restart Windows.
  if (
    only !== undefined &&
    !["infinitary", "tailscale", ...existingSshOnly].includes(only)
  ) {
    throw new Error(`Unknown deploy step: ${String(only)}`)
  }
  const narrow = existingSshOnly.includes(only)
  const job = jobLogin()
  // A reviewed job has a key and a host key for this one machine, and none for the Proxmox node
  // enable-ssh goes through.
  const existingSsh = narrow || job !== undefined
  const playbook =
    narrow || only === "infinitary" || only === "tailscale"
      ? `${only}.yml`
      : "deploy.yml"
  const ip = await requireConfig(configurationApi, "windows-dev/ip")
  const username = await requireConfig(configurationApi, "windows-dev/username")
  const sshPublicKeys = parseSshPublicKeys(
    "windows-dev/public",
    await requireConfig(configurationApi, "windows-dev/public"),
  )
  const password = narrow
    ? undefined
    : await requireConfig(configurationApi, "windows-dev/password")
  const tailscaleAuthKey =
    narrow || only === "infinitary"
      ? ""
      : await readOptional(configurationApi, "tailscale/auth-key")

  // The crew's commit-signing key, only for the steps that set it up. Optional: without it
  // the play says so and writes nothing.
  const crewSigningKey =
    narrow || only === "tailscale"
      ? ""
      : await readOptional(configurationApi, "windows-dev/crew-signing-key")

  /** Runs the play on the guest. Without a key that logs in it runs nothing and gives false, unless `repaired`. */
  const deployTo = (host: MachineHost, repaired: boolean): Promise<boolean> =>
    withSshPublicKeyIdentities(
      job?.keys ?? sshPublicKeys,
      "publickey",
      async (select) => {
        // One key per fresh connection, so a long list cannot use up the server's
        // MaxAuthTries before the key the guest holds.
        const identity = await select((args) => canLogin(ip, username, args))
        if (!identity.found && !repaired) return false
        // Set for this call only, because shelljs writes the whole environment to a
        // temporary file whenever it runs a command synchronously. Without a key in
        // 1Password it is empty, so the play never uses one from the caller's shell.
        if (!narrow) process.env.TAILSCALE_AUTH_KEY = tailscaleAuthKey
        try {
          await runPlaybook(
            path.join(__dirname, "..", "src", "deployment", playbook),
            [host],
            {
              ansible_user: username,
              ansible_connection: "ssh",
              ...identity.ansibleVars,
              // Must match the DefaultShell the first-logon script sets.
              ansible_shell_type: "powershell",
              ansible_port: 22,
              windows_timezone: "Eastern Standard Time",
            },
            undefined,
            narrow
              ? undefined
              : {
                  windows_password: password,
                  ...(crewSigningKey
                    ? { crew_signing_key: crewSigningKey }
                    : {}),
                },
          )
        } finally {
          if (!narrow) delete process.env.TAILSCALE_AUTH_KEY
        }
        return true
      },
      { destination: `${username}@${ip}`, host, direct: existingSsh },
    )

  if (await deployTo(await savedHost(configurationApi, "windows-dev"), false)) {
    return
  }
  if (existingSsh) {
    throw new Error(
      "SSH to windows-dev failed. This target only uses the SSH server that is there and does not change SSH setup.",
    )
  }
  logger.info(
    "SSH to windows-dev does not work yet: running enable-ssh through the guest agent first.",
  )
  await ensureSshServer(configurationApi)
  await waitForPort(
    ip,
    22,
    sshWaitMs,
    `windows-dev (${ip}) still does not answer on port 22 ${sshWaitMs / 1000}s after enable-ssh. Read C:\\Windows\\Temp\\windows-dev-enable-ssh.log in the guest, see "No SSH" in resources/windows-dev/README.md.`,
  )
  await deployTo(await savedHost(configurationApi, "windows-dev"), true)
}

export default run
