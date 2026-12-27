import path from "path"
import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { parseHostKey, withPinnedPasswordLogin } from "@ha/ssh-public-keys"

type Nut = {
  serverHost: string
  monitorUsername: string
  monitorPassword: string
}

/**
 * UPS monitoring is opt-in (PBS_ENABLE_NUT=1): the NUT server is the TrueNAS
 * host, and the monitor account is read only when it is wanted, so a deploy
 * without NUT does not need those fields.
 */
const getNut = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<Nut> => ({
  serverHost: await configurationApi.get("truenas/ip"),
  monitorUsername: await configurationApi.get("nut/monitor-username"),
  monitorPassword: await configurationApi.get("nut/monitor-password"),
})

/** The value when it is one public key line of the type it names, which the play can install. */
const onePublicKey = (name: string, value: string): string => {
  const key = value.trim()
  let usable = false
  try {
    const [type, blob] = parseHostKey(key).split(" ")
    const bytes = Buffer.from(blob!, "base64")
    usable =
      !/[\r\n]/.test(key) &&
      bytes.length > 4 + type!.length &&
      bytes.readUInt32BE(0) === type!.length &&
      bytes.subarray(4, 4 + type!.length).toString() === type
  } catch {
    // Not a key line at all, which the error below says without quoting the field.
  }
  if (!usable) {
    throw new Error(
      `Configuration value "${name}" is not one public key line (ssh-ed25519 AAAA...). Save the public key in that item of OP_VAULT.`,
    )
  }
  return key
}

/**
 * The login password, the backup user's password and the NUT monitor password
 * go to the play through runPlaybook's `secretVars`, in ansible-playbook's
 * environment rather than a file, never on a command line. Andrew's public key
 * goes the same way, so its comment may hold any character. The other values
 * are not secrets and go as extra vars.
 *
 * With PBS_REQUIRE_HOST_KEY=1, as the phone job sets, the password goes only to the machine that holds
 * the host key saved as pbs/ssh-host-key: nobody is at a terminal to notice another machine answering.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await configurationApi.get("pbs/ip")
  const username = await configurationApi.get("pbs/username")
  const password = await configurationApi.get("pbs/password")
  const backupUsername = await configurationApi.get("pbs/backup-username")
  const backupPassword = await configurationApi.get("pbs/backup-password")
  const observabilityHost = await configurationApi.get("k8s/ip")
  const andrewSshPublicKey = onePublicKey(
    "andrew-mbp/public-key",
    await configurationApi.get("andrew-mbp/public-key"),
  )
  const hostKey =
    process.env["PBS_REQUIRE_HOST_KEY"] === "1"
      ? onePublicKey(
          "pbs/ssh-host-key",
          await (configurationApi.get as (name: string) => Promise<string>)(
            "pbs/ssh-host-key",
          ),
        )
      : undefined
  const nut =
    process.env["PBS_ENABLE_NUT"] === "1"
      ? await getNut(configurationApi)
      : undefined

  const play = async (pinned?: Record<string, string>): Promise<void> => {
    await runPlaybook(
      path.join(__dirname, "deploy.yml"),
      [ip],
      {
        ansible_user: username,
        // The host is reached with its password, never a key.
        ansible_ssh_common_args:
          "-o PreferredAuthentications=password -o PubkeyAuthentication=no",
        // Ansible hands the password to ssh through sshpass and a pipe. Its default
        // since ansible-core 2.19, ssh's askpass helper, puts the password in a
        // /dev/shm segment for every ssh command, and a deploy ended by kill -9
        // leaves that segment until the computer restarts.
        ansible_ssh_password_mechanism: "sshpass",
        ...pinned,
        pbs_backup_username: backupUsername,
        observability_host: observabilityHost,
        pbs_nut_enabled: nut !== undefined,
        ...(nut && {
          nut_server_host: nut.serverHost,
          nut_monitor_username: nut.monitorUsername,
        }),
      },
      undefined,
      {
        ansible_password: password,
        pbs_backup_password: backupPassword,
        andrew_ssh_public_key: andrewSshPublicKey,
        ...(nut && { nut_monitor_password: nut.monitorPassword }),
      },
    )
  }

  if (hostKey === undefined) {
    await play()
  } else {
    await withPinnedPasswordLogin(`${username}@${ip}`, hostKey, play)
  }
}

export default run
