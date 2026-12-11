import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"
import { withOperatorIdentity } from "./operator-identity"

/**
 * Sets up the Windows guest after the unattended install. Ansible reaches it
 * over the OpenSSH server the first-logon script installed, with the operator's
 * key `windows-dev/public` (its private half stays in the SSH agent, 1Password's, and
 * is matched by the public half). The transport lives here, not in
 * the playbook. The Windows password is not needed: nothing here elevates.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "windows-dev/ip")
  const username = await requireConfig(configurationApi, "windows-dev/username")
  const sshPublicKey = await requireConfig(
    configurationApi,
    "windows-dev/public",
  )

  await withOperatorIdentity(sshPublicKey, (sshCommonArgs) =>
    runPlaybook(
      path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
      [ip],
      {
        ansible_user: username,
        ansible_connection: "ssh",
        ansible_ssh_common_args: sshCommonArgs,
        // Must match the DefaultShell the first-logon script sets.
        ansible_shell_type: "powershell",
        ansible_port: 22,
        windows_timezone: "Eastern Standard Time",
      },
    ),
  )
}

export default run
