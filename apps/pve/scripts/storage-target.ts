import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"

import { resolveNode, type PveNode } from "./node"
import { withOperatorIdentity } from "./operator-identity"
import { storageVars } from "./storage-vars"

/**
 * Runs one playbook against a node, as root like `deploy`. Only the storage targets use it.
 */
const runOnNode = async (
  configurationApi: ConfigurationApi<Configuration>,
  node: PveNode,
  playbookFile: string,
  vars: Record<string, unknown>,
): Promise<void> => {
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
          ...vars,
        },
        undefined,
        login.secretVars,
      ),
  )
}

/**
 * Runs one playbook of the storage bridge against the node PVE_NODE selects: pve-next
 * without it, as before, or a node of its own 1Password item (pve-node-2).
 */
const runStoragePlaybook = async (
  configurationApi: ConfigurationApi<Configuration>,
  env: NodeJS.ProcessEnv,
  playbookFile: string,
  options: { needNic: boolean; extraVars?: Record<string, unknown> },
): Promise<void> => {
  const node = await resolveNode(configurationApi, env)
  await runOnNode(configurationApi, node, playbookFile, {
    ...storageVars(env, options),
    ...(options.extraVars ?? {}),
  })
}

export { runOnNode, runStoragePlaybook }
