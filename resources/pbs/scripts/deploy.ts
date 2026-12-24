import { execFile as execFileCb } from "child_process"
import { mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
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

/**
 * The cluster's third vote is opt-in (PBS_QDEVICE=1): the two nodes' addresses come from their
 * 1Password items (pve-next and PVE_NODE, default pve-node-2), and the cluster root key is the
 * public key root has on pve-next, read over SSH with the operator's own login. That key is what
 * `pvecm qdevice setup` presents when it runs on pve-next.
 */
const PUBLIC_KEY_LINE = /^(ssh-(ed25519|rsa) \S+|ecdsa-sha2-\S+ \S+)$/

const getQdevice = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<{ nodes: string[]; rootKey: string }> => {
  const item = process.env["PVE_NODE"]?.trim() || "pve-node-2"
  const first = (await configurationApi.get("pve-next/host")).trim()
  const second = (
    await (configurationApi.get as (name: string) => Promise<string>)(
      `${item}/host`,
    )
  ).trim()
  if (first === second) {
    throw new Error(`The host field of ${item} is the address of pve-next.`)
  }
  // The login is made under strict checking against the host key verified at pve-next's console
  // and saved in 1Password, so the key read here is pve-next's and nothing in between.
  const hostKey = (await configurationApi.get("pve-next/ssh-host-key")).trim()
  if (!PUBLIC_KEY_LINE.test(hostKey)) {
    throw new Error(
      "The pve-next host key in 1Password is empty or not one public key line (ssh-ed25519 AAAA...). Read it at the console and save it before the Qdevice deploy.",
    )
  }
  const directory = await mkdtemp(path.join(tmpdir(), "pbs-qdevice-"))
  let stdout: string
  try {
    const knownHosts = path.join(directory, "known_hosts")
    await writeFile(knownHosts, `${first} ${hostKey}\n`, { mode: 0o600 })
    ;({ stdout } = await execFile("ssh", [
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${knownHosts}`,
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "VerifyHostKeyDNS=no",
      `root@${first}`,
      "cat",
      "/root/.ssh/id_rsa.pub",
    ]))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
  const keys = stdout.split("\n").filter((line) => line.trim() !== "")
  if (keys.length !== 1 || !/^ssh-\S+ \S+/.test(keys[0])) {
    throw new Error(
      "root on pve-next must have exactly one public key in /root/.ssh/id_rsa.pub (the cluster key).",
    )
  }
  return { nodes: [first, second], rootKey: keys[0].trim() }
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

  const qdeviceMode = process.env["PBS_QDEVICE"]
  if (qdeviceMode !== undefined && qdeviceMode !== "1") {
    throw new Error("PBS_QDEVICE must be 1 or unset.")
  }
  const qdevice =
    qdeviceMode !== undefined ? await getQdevice(configurationApi) : undefined

  // The qdevice deploy hands the PBS VM its root password and the cluster key, so it logs in
  // only under the host key verified at the VM's console and saved in 1Password.
  const pinDirectory = qdevice
    ? await mkdtemp(path.join(tmpdir(), "pbs-pin-"))
    : undefined
  try {
    let pinnedArgs = ""
    if (pinDirectory) {
      const pbsKey = (await configurationApi.get("pbs/ssh-host-key")).trim()
      if (!PUBLIC_KEY_LINE.test(pbsKey)) {
        throw new Error(
          "The PBS VM host key in 1Password (pbs/ssh-host-key) is empty or not one public key line (ssh-ed25519 AAAA...). Read it at the VM's console and save it before the Qdevice deploy.",
        )
      }
      const knownHosts = path.join(pinDirectory, "known_hosts")
      await writeFile(knownHosts, `${ip} ${pbsKey}\n`, { mode: 0o600 })
      pinnedArgs = ` -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${knownHosts} -o GlobalKnownHostsFile=/dev/null -o VerifyHostKeyDNS=no`
    }
    await runPlaybook(
      path.join(__dirname, "deploy.yml"),
      [ip],
      {
        ansible_user: username,
        // The host is reached with its password, never a key.
        ansible_ssh_common_args:
          "-o PreferredAuthentications=password -o PubkeyAuthentication=no" +
          pinnedArgs,
        ...(qdevice && { ansible_host_key_checking: true }),
        // Ansible hands the password to ssh through sshpass and a pipe. Its default
        // since ansible-core 2.19, ssh's askpass helper, puts the password in a
        // /dev/shm segment for every ssh command, and a deploy ended by kill -9
        // leaves that segment until the computer restarts.
        ansible_ssh_password_mechanism: "sshpass",
        pbs_backup_username: backupUsername,
        observability_host: observabilityHost,
        pbs_nut_enabled: nut !== undefined,
        pbs_qdevice_enabled: qdevice !== undefined,
        ...(qdevice && { pbs_qdevice_nodes: qdevice.nodes }),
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
        ...(qdevice && { pbs_cluster_root_key: qdevice.rootKey }),
      },
    )
  } finally {
    if (pinDirectory) await rm(pinDirectory, { recursive: true, force: true })
  }
}

export default run
