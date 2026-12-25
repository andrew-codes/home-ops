import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { parseHostKey, withPinnedPasswordLogin } from "@ha/ssh-public-keys"
import { isIP } from "net"
import path from "path"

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
  const read = async (name: string): Promise<string> =>
    (
      await (configurationApi.get as (name: string) => Promise<string>)(name)
    ).trim()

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
  const savedKey = await read("pbs/ssh-host-key")
  let hostKey: string
  try {
    hostKey = parseHostKey(savedKey)
  } catch {
    throw new Error(
      "The pbs/ssh-host-key field in 1Password is empty or not one public key line (ssh-ed25519 AAAA...). Read the key at the PBS VM's console and save it first, see the README.",
    )
  }
  const ip = await read("pbs/ip")
  const username = await read("pbs/username")
  const password = await configurationApi.get("pbs/password")

  await withPinnedPasswordLogin(`${username}@${ip}`, hostKey, (sshVars) =>
    runPlaybook(
      path.join(__dirname, "qdevice.yml"),
      [ip],
      { ...sshVars, ansible_user: username, pbs_qdevice_nodes: nodes },
      undefined,
      { ansible_password: password },
    ),
  )
}

export default run
