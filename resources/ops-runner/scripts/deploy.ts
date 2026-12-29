import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  ansibleKeyList,
  parseSshPublicKeys,
  savedHost,
} from "@ha/ssh-public-keys"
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
  const requesters: {
    id: (typeof requesterIds)[number]
    key: ReturnType<typeof ansibleKeyList>[number]
  }[] = []
  for (const id of requesterIds) {
    const field = `ops-runner/${id}-key` as const
    const value = await requesterKey(configurationApi, field)
    if (!value) continue
    const keys = parseSshPublicKeys(field, value)
    if (keys.length !== 1) {
      throw new Error(`Configuration value "${field}" must hold one key.`)
    }
    requesters.push({ id, key: ansibleKeyList(keys)[0] })
  }
  await runPlaybook(
    path.join(__dirname, "..", "src", "deployment", "deploy.yml"),
    [await savedHost(configurationApi, "ops-runner")],
    {
      ansible_user: await read("ops-runner/username"),
      ops_runner_enabled: runnerEnabled,
      ops_runner_ssh_sources: (await read("ops-runner/ssh-sources"))
        .split(",")
        .map((source) => source.trim()),
      ops_runner_upstream_dns: await read("proxmox/nameserver"),
    },
    undefined,
    // A requester makes its own key, so its text must reach neither the shell
    // command nor Ansible's templating.
    { ops_runner_requesters: requesters },
  )
}

export default run
