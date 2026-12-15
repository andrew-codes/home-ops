import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import path from "path"
import {
  parseSshPublicKeys,
  withSshPublicKeyIdentities,
} from "@ha/ssh-public-keys"
import { requireConfig } from "./config"
import { ensureSshServer } from "./enable-ssh"
import { canLogin, waitForPort } from "./ssh-probe"

/**
 * Sets up the Windows guest after the unattended install. Ansible reaches it
 * over the OpenSSH server the first-logon script installed, with the operator's
 * keys `windows-dev/public` (its private half stays in the SSH agent, 1Password's, and
 * is matched by the public half). The transport lives here, not in
 * the playbook. The Windows password is not needed: nothing here elevates.
 *
 * Before the play, a read-only login probe checks that SSH works. When it does
 * not (no server yet, a first logon that did not finish, a missing key), the
 * idempotent enable-ssh step runs through the Proxmox guest agent first, then
 * deploy waits a bounded time for port 22. A working guest is not touched.
 */
const sshWaitMs = 120_000

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "windows-dev/ip")
  const username = await requireConfig(configurationApi, "windows-dev/username")
  const sshPublicKeys = parseSshPublicKeys(
    "windows-dev/public",
    await requireConfig(configurationApi, "windows-dev/public"),
  )

  await withSshPublicKeyIdentities(
    sshPublicKeys,
    "publickey",
    async (_allKeys, select) => {
      // One key per fresh connection, so a long list cannot use up the server's
      // MaxAuthTries before the key the guest holds.
      const login = (args: string) => canLogin(ip, username, args)
      let identity = await select(login)
      if (!identity.found) {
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
        identity = await select(login)
      }
      await runPlaybook(
        path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
        [ip],
        {
          ansible_user: username,
          ansible_connection: "ssh",
          ansible_ssh_common_args: identity.sshCommonArgs,
          // Must match the DefaultShell the first-logon script sets.
          ansible_shell_type: "powershell",
          ansible_port: 22,
          windows_timezone: "Eastern Standard Time",
        },
      )
    },
    { destination: `${username}@${ip}` },
  )
}

export default run
