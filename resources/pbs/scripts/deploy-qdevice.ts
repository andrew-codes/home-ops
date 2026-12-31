import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { isIP } from "net"
import path from "path"
import { reader, withPbsLogin } from "./pbs-login"

/**
 * Prepares the PBS VM to hold the third vote of the Proxmox VE cluster (apps/pve): corosync-qnetd,
 * open to the two nodes only. It touches nothing else on the VM, the UPS monitor included, and adds no
 * key: the cluster join lets pve-next's root key in for the minutes it needs it. A key that a join
 * could not take away is removed here.
 *
 * The nodes are pve-next and the node of the 1Password item pve-node-2; PVE_NODE names another, as it
 * does for pve:cluster-join. The login password goes only to the machine that holds the host key saved
 * as pbs/ssh-host-key.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
): Promise<void> => {
  const read = reader(configurationApi)

  const nodeItem = process.env.PVE_NODE?.trim() || "pve-node-2"
  const nodes: string[] = []
  for (const item of ["pve-next", nodeItem]) {
    const address = await read(`${item}/host`)
    if (isIP(address) === 0 || nodes.includes(address)) {
      throw new Error(
        `The host field of ${item} in 1Password must be that node's own IP address: the firewall lets in only the two nodes.`,
      )
    }
    nodes.push(address)
  }

  await withPbsLogin(configurationApi, ({ host, vars, secretVars }) =>
    runPlaybook(
      path.join(__dirname, "qdevice.yml"),
      [host],
      { ...vars, pbs_qdevice_nodes: nodes },
      undefined,
      secretVars,
    ),
  )
}

export default run
