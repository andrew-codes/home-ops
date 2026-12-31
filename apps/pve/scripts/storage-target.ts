import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"

import { resolveNode } from "./node"
import { withOperatorIdentity } from "./operator-identity"
import { storageVars } from "./storage-vars"

/**
 * Runs one storage playbook against the node PVE_NODE selects: pve-next without it, as
 * before, or a node of its own 1Password item (pve-node-2). Only the storage targets use it.
 */
const runStoragePlaybook = async (
  configurationApi: ConfigurationApi<Configuration>,
  env: NodeJS.ProcessEnv,
  playbookFile: string,
  options: { needNic: boolean; extraVars?: Record<string, unknown> },
): Promise<void> => {
  const node = await resolveNode(configurationApi, env)
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")

  const playbook = path.join(__dirname, "..", "src", "deploy", playbookFile)
  await withOperatorIdentity(
    operatorKeys,
    node.host,
    await node.rootPassword(),
    (login) =>
      runPlaybook(
        playbook,
        [node.host],
        {
          // The operator key, or the password before one logs in, like `deploy`.
          ...login.vars,
          ...node.vars,
          ...storageVars(env, options),
          ...(options.extraVars ?? {}),
        },
        undefined,
        login.secretVars,
      ),
  )
}

export { runStoragePlaybook }
