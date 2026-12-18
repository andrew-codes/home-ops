import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"

type Backup = {
  ip?: string
  username?: string
  password?: string
  os?: string
  profileName?: string
}

const isMac = (backup: Backup): boolean => backup.os?.toLowerCase() === "macos"

// 1Password keeps each key on one line, with its line breaks written as \n.
const keyText = (stored: string): string =>
  `${stored.replace(/\\n/g, "\n").trimEnd()}\n`

// Ansible reads ansible_ssh_private_key with the cryptography library's OpenSSH
// key reader, which refuses every other format, PEM included.
const openSshPrivateKey = /^-----BEGIN OPENSSH PRIVATE KEY-----\n/

const readKey = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: "backup/nas/ssh-key/private" | "backup/ssh-key/private",
): Promise<string> => {
  const stored = await configurationApi.get(name)
  if (!stored?.trim()) {
    throw new Error(`${name} is empty.`)
  }
  return keyText(stored)
}

/**
 * Turns on the ssh-agent Ansible starts and stops for one run (ansible-core
 * 2.19 and later), so ansible_ssh_private_key reaches ssh through the agent
 * rather than a key file. It is set on process.env only while the Mac play
 * runs, because runPlaybook hands ansible-playbook the environment as it is
 * then.
 */
const withAnsibleSshAgent = async (play: () => Promise<void>) => {
  const before = process.env["ANSIBLE_SSH_AGENT"]
  process.env["ANSIBLE_SSH_AGENT"] = "auto"
  try {
    await play()
  } finally {
    if (before === undefined) {
      delete process.env["ANSIBLE_SSH_AGENT"]
    } else {
      process.env["ANSIBLE_SSH_AGENT"] = before
    }
  }
}

/**
 * The NAS key, each Windows account's password and the key that logs in to
 * the Macs go to the plays through runPlaybook's `secretVars`, in
 * ansible-playbook's environment rather than a file, never on a command line.
 * The plays write the NAS key to the user's ~/.ssh/nas_rsa on each computer.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const backups: Backup[] = JSON.parse(
    (await configurationApi.get("backup/config")) ?? "[]",
  )
  const nasKey = await readKey(configurationApi, "backup/nas/ssh-key/private")
  const deployKey = backups.some(isMac)
    ? await readKey(configurationApi, "backup/ssh-key/private")
    : undefined
  if (deployKey !== undefined && !openSshPrivateKey.test(deployKey)) {
    throw new Error(
      'backup/ssh-key/private must be a key in OpenSSH format (BEGIN OPENSSH PRIVATE KEY), the only format Ansible\'s ssh-agent loads. `ssh-keygen -p -f <a copy of the key>` rewrites a copy in that format, and `op read "op://<vault>/<item>/private key?ssh-format=openssh"` reads a 1Password SSH Key item in it.',
    )
  }

  const artifactsPath = path.join(__dirname, "..", "._packaged")
  for (const backup of backups) {
    const { ip, username, password, os, profileName } = backup
    logger.info(`Deploying backup for ${username} on ${ip}`)
    if (!ip || !username || !os) {
      throw new Error(
        "Invalid backup configuration: requires an ip, username and os",
      )
    }

    const artifactPath = path.join(artifactsPath, ip, username)

    if (isMac(backup)) {
      await withAnsibleSshAgent(() =>
        runPlaybook(
          path.join(__dirname, "..", "src", "deployment", "osx_deploy.yml"),
          [ip],
          { ansibleUser: username, artifactPath },
          undefined,
          { ansible_ssh_private_key: deployKey, nas_ssh_key: nasKey },
        ),
      )
    } else {
      if (!password) {
        throw new Error(
          `Invalid backup configuration: ${username} on ${ip} is a Windows backup, which requires a password`,
        )
      }
      await runPlaybook(
        path.join(__dirname, "..", "src", "deployment", "windows_deploy.yml"),
        [ip],
        {
          ansible_user: username,
          ansible_port: 5986,
          ansible_winrm_transport: "basic",
          ansible_winrm_server_cert_validation: "ignore",
          profileName: profileName ?? username,
          artifactPath,
        },
        undefined,
        { ansible_password: password, nas_ssh_key: nasKey },
      )
    }
  }
}

export default run
