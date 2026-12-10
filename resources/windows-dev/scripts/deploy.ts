import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requireConfig } from "./config"

/**
 * Sets up the Windows guest after the unattended install. Ansible reaches it
 * over the OpenSSH server the first-logon script installed, with the operator's
 * key from the SSH agent, as for apps/gaming-pc. The transport lives here, not in
 * the playbook. The Windows password is not needed: nothing here elevates.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const ip = await requireConfig(configurationApi, "windows-dev/ip")
  const username = await requireConfig(configurationApi, "windows-dev/username")

  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
    [ip],
    {
      ansible_user: username,
      ansible_connection: "ssh",
      // Must match the DefaultShell the first-logon script sets.
      ansible_shell_type: "powershell",
      ansible_port: 22,
      windows_timezone: "Eastern Standard Time",
    },
  )
}

export default run
