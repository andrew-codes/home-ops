import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import { requesterKey, requireConfig } from "./settings"
import { assertEnabled, requesterIds, runnerEnabled } from "./vm"

/**
 * Installs the runner service on its VM. Disabled: see vm.ts. It sends no
 * secret: the 1Password token is put on the runner by its administrator, never
 * by a deploy.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  assertEnabled()
  const read = (name: keyof Configuration) =>
    requireConfig(configurationApi, name)
  const requesters = []
  for (const id of requesterIds) {
    const key = await requesterKey(configurationApi, `ops-runner/${id}-key`)
    if (key) requesters.push({ id, key })
  }
  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
    [await read("ops-runner/ip")],
    {
      ansible_user: await read("ops-runner/username"),
      ops_runner_enabled: runnerEnabled,
      ops_runner_requesters: requesters,
      ops_runner_ssh_sources: (await read("ops-runner/ssh-sources"))
        .split(",")
        .map((source) => source.trim()),
      ops_runner_upstream_dns: await read("proxmox/nameserver"),
    },
  )
}

export default run
