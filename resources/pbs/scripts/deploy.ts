import { execFile } from "child_process"
import { mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  configuredFor,
  parseSshPublicKeys,
  probeSshLogin,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"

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

/** The field's one public key. The play changes the host before it installs a key, so a bad one stops here. */
const onePublicKey = (name: string, value: string): string => {
  const keys = parseSshPublicKeys(name, value)
  if (keys.length !== 1) {
    throw new Error(
      `${name}: holds more than one public key. Save one in that item of OP_VAULT.`,
    )
  }
  return keys[0]!
}

/**
 * firstmate's key for this server, which the server accepts from firstmate only. The set-up command saves
 * it (scripts/bin/set-up-firstmate-keys); before that there is none.
 */
const firstmateKey = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<string[]> => {
  const name = "pbs-firstmate-ssh/public key"
  const value = await (
    configurationApi.get as (name: string) => Promise<string>
  )(name).catch(() => undefined)
  return value === undefined ? [] : [onePublicKey(name, value)]
}

const output = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input?: string,
): Promise<string | undefined> =>
  new Promise((resolve, reject) => {
    const child = execFile(command, args, { env }, (error, stdout) =>
      resolve(error ? undefined : String(stdout)),
    )
    // A command that exits before it reads its input breaks the pipe. Its exit status, above, is its answer.
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") {
        reject(error)
      }
    })
    child.stdin?.end(input)
  })

/**
 * Asks the agent ssh uses for one signature by this key before the first sign-in, so that 1Password shows
 * its approval at once: a sign-in that waits on an unseen prompt times out. Does nothing when the agent
 * does not hold the key, as in a job with its own agent.
 */
const requestSigning = async (
  destination: string,
  publicKey: string,
): Promise<void> => {
  const { agent } = await configuredFor("ssh", destination)
  if (!agent) {
    return
  }
  const env = { ...process.env, SSH_AUTH_SOCK: agent }
  const held = await output("ssh-add", ["-L"], env)
  if (!held?.includes(publicKey.split(" ")[1]!)) {
    return
  }
  const folder = await mkdtemp(path.join(tmpdir(), "pbs-sign-"))
  try {
    const file = path.join(folder, "key.pub")
    await writeFile(file, `${publicKey}\n`, { mode: 0o600 })
    const signature = await output(
      "ssh-keygen",
      ["-Y", "sign", "-f", file, "-n", "home-ops"],
      env,
      "home-ops pbs deploy\n",
    )
    if (signature === undefined) {
      throw new Error(
        "The signing request was not approved, so nothing signs in. Approve it in 1Password and run the deploy again.",
      )
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

/**
 * The host is signed in to with an SSH key: Andrew's, or firstmate's where that is the one in the agent.
 *
 * The backup user's password and the NUT monitor password
 * go to the play through runPlaybook's `secretVars`, in ansible-playbook's
 * environment rather than a file, never on a command line. Andrew's public key
 * goes the same way, so its comment may hold any character. The other values
 * are not secrets and go as extra vars.
 *
 * With PBS_REQUIRE_HOST_KEY=1, as the job sets, they go only to the machine that holds the host key
 * saved as pbs/ssh-host-key: nobody is at a terminal to notice another machine answering.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await configurationApi.get("pbs/ip")
  const username = await configurationApi.get("pbs/username")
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
  const keys = [andrewSshPublicKey, ...(await firstmateKey(configurationApi))]
  const nut =
    process.env["PBS_ENABLE_NUT"] === "1"
      ? await getNut(configurationApi)
      : undefined

  const play = async (login: Record<string, string>): Promise<void> => {
    await runPlaybook(
      path.join(__dirname, "deploy.yml"),
      [ip],
      {
        ansible_user: username,
        ...login,
        // A shared connection ssh keeps open can outlive the job, so the job opens none. -F keeps out
        // the ssh settings of the account, which can run programs.
        ...(hostKey !== undefined && {
          ansible_ssh_args:
            "-F /dev/null -C -o ControlMaster=no -o ControlPath=none",
        }),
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
        pbs_backup_password: backupPassword,
        andrew_ssh_public_key: andrewSshPublicKey,
        ...(nut && { nut_monitor_password: nut.monitorPassword }),
      },
    )
  }

  const destination = `${username}@${ip}`
  await withSshPublicKeyIdentities(
    keys,
    "publickey",
    async (select) => {
      await requestSigning(destination, andrewSshPublicKey)
      const identity = await select((args) => probeSshLogin(destination, args))
      if (!identity.found) {
        throw new Error(
          `SSH to ${destination} accepted none of the keys, or the host did not answer. The account needs andrew-mbp/public-key in its authorized_keys (README, "Andrew's SSH key").`,
        )
      }
      await play(identity.ansibleVars)
    },
    { destination, ...(hostKey !== undefined && { hostKey }) },
  )
}

export default run
