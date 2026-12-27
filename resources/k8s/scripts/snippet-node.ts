import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { ansibleKeyList, parseSshPublicKeyFields } from "@ha/ssh-public-keys"
import path from "path"

import { requireConfig } from "./config"
import { nodeHostname } from "./node"
import { provisionDir } from "./vm"

/**
 * Writes k8s-main's cloud-init snippet on pve-node-2, the node that takes the VM, so the
 * move's check that the snippet is on the target passes. It writes only the snippet (and
 * enables snippets on the node's local storage), with the same keys `provision` writes on
 * the VM's node. The VM is not created or moved here.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const host = (await requireConfig(configurationApi, "pve-node-2/host")).trim()
  // One public key per line in each field, checked before anything is written (as vmSettings does).
  const sshPublicKeys = parseSshPublicKeyFields([
    {
      field: "proxmox/ssh-key/public",
      value: await requireConfig(configurationApi, "proxmox/ssh-key/public"),
    },
    {
      field: "dev/ssh-key/public",
      value: await requireConfig(configurationApi, "dev/ssh-key/public"),
    },
  ])

  await runPlaybook(
    path.join(provisionDir, "snippet-node.yml"),
    [host],
    { hostname: nodeHostname },
    undefined,
    // Secret variables stay off the command line, as in provision.ts.
    { ssh_public_keys: ansibleKeyList(sshPublicKeys) },
  )
}

export default run
