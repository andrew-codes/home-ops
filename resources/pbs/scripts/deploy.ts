import { execFile as execFileCb } from "child_process"
import path from "path"
import { promisify } from "util"
import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

const execFile = promisify(execFileCb)

/**
 * Andrew's personal SSH key lives in the "Private" 1Password vault as
 * the "andrew-mbp" item, independent of OP_VAULT (the shared infra-secrets
 * vault every other configurationApi.get() call reads from), so it is read
 * directly here rather than through configurationApi/secretNames.
 */
const getAndrewSshPublicKey = async (): Promise<string> => {
  const { stdout } = await execFile("op", [
    "read",
    "--no-newline",
    "op://Private/andrew-mbp/public key",
  ])
  return stdout
}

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

/**
 * The login password, the backup user's password and the NUT monitor password
 * go to the play through runPlaybook's `secretVars`, in ansible-playbook's
 * environment rather than a file, never on a command line. Andrew's public key
 * goes the same way, so its comment may hold any character. The other values
 * are not secrets and go as extra vars.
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
  const andrewSshPublicKey = await getAndrewSshPublicKey()
  const nut =
    process.env["PBS_ENABLE_NUT"] === "1"
      ? await getNut(configurationApi)
      : undefined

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

export default run
