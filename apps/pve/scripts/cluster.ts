import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { parseHostKey } from "@ha/ssh-public-keys"
import { randomUUID } from "crypto"
import path from "path"

import type { PveNode } from "./node"
import { defaultNode, resolveNode } from "./node"
import type { OperatorLogin } from "./operator-identity"
import { withOperatorIdentity } from "./operator-identity"
import { readReservations, readRouterPin } from "./reservations"

type ClusterOptions = { mode?: string }

const secondNodeItem = "pve-node-2"

/**
 * Checks that pve-next and the node of the 1Password item pve-node-2 (PVE_NODE names another)
 * can form a Proxmox VE cluster, and changes nothing. Run by the captain only.
 *
 *   nx run pve:cluster-check   read-only: refuses unless the nodes can form the cluster
 *
 * The join and the third vote on the PBS VM are a later step. PVE_CLUSTER_NAME (home) cannot be
 * renamed afterwards. PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed accepts that local-lvm will be
 * restricted to pve-next when the new node has no LVM-thin pool pve/data. The password reaches
 * ansible-playbook in its environment (runPlaybook's secretVars), never on a command line.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: ClusterOptions = {},
): Promise<void> => {
  if (options.mode !== "check") {
    throw new Error(`Unknown mode "${options.mode}"; use check.`)
  }
  const item = process.env.PVE_NODE?.trim() || secondNodeItem
  if (item === defaultNode) {
    throw new Error(
      "PVE_NODE names the node that joins pve-next, so it cannot be pve-next.",
    )
  }

  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")
  const qdeviceHost = (await configurationApi.get("pbs/ip")).trim()
  if (!qdeviceHost) {
    throw new Error(
      "The third vote is the PBS VM, but the pbs/ip item in 1Password is empty.",
    )
  }
  // The three machines' host keys, verified at their consoles and kept in 1Password: every
  // connection of the run refuses any other key, so a rebuilt machine is refused until its new
  // key is saved (README, "Checking the cluster").
  const hostKeyOf = (name: string, value: string): string => {
    try {
      return parseHostKey(value)
    } catch {
      throw new Error(
        `The ${name} host key in 1Password is empty or not one public key line (ssh-ed25519 AAAA...). Read it at the console, see the README, and save it before the cluster commands run.`,
      )
    }
  }
  const pbsHostKey = hostKeyOf(
    "pbs",
    await configurationApi.get("pbs/ssh-host-key"),
  )

  const first = await resolveNode(configurationApi, {})
  const second = await resolveNode(configurationApi, {
    PVE_NODE: item,
  } as NodeJS.ProcessEnv)
  if (first.host === second.host) {
    throw new Error(
      `The host field of ${item} is the address of pve-next. Each node needs its own address.`,
    )
  }
  // Every pin is checked before the first session is opened: a pin that is blank or does not
  // match the one in the environment must stop the run before any login sends a credential.
  const routerPin = await readRouterPin(configurationApi, process.env)
  const firstHostKey = hostKeyOf("pve-next", await first.sshHostKey())
  const secondHostKey = hostKeyOf(item, await second.sshHostKey())
  logger.info(`Checking the cluster of pve-next and ${item}`)
  const rootPassword = await first.rootPassword()
  await withOperatorIdentity(
    operatorKeys,
    first.host,
    rootPassword,
    async (firstLogin) => {
      if (Object.keys(firstLogin.secretVars).length > 0) {
        throw new Error(
          "pve-next does not accept an operator key yet. Deploy it first (yarn nx run pve:deploy).",
        )
      }
      await checkCluster(first, second, secondHostKey, firstLogin, rootPassword)
    },
    firstHostKey,
  )

  async function checkCluster(
    first: PveNode,
    second: PveNode,
    secondHostKey: string,
    firstLogin: OperatorLogin,
    rootPassword: string,
  ): Promise<void> {
    const reservations = await readReservations(
      configurationApi,
      [first.host, second.host],
      process.env,
      routerPin,
    )
    await withOperatorIdentity(
      operatorKeys,
      second.host,
      "",
      async (secondLogin) => {
        // Both nodes are reached with the operator key: a node that still takes only the
        // password has not been deployed, and a deploy comes first.
        if (Object.keys(secondLogin.secretVars).length > 0) {
          throw new Error(
            `${item} does not accept an operator key yet. Deploy it first (yarn nx run pve:deploy).`,
          )
        }
        // The playbook's first task sets each node's login on that node (add_host), so a task
        // delegated to a node uses the connection of that node, not of the host that delegates.
        const byHost: Record<string, Record<string, string>> = {
          [first.host]: firstLogin.vars,
          [second.host]: secondLogin.vars,
        }
        await runPlaybook(
          path.join(__dirname, "..", "src", "deploy", "cluster.yml"),
          [first.host, second.host],
          {
            cluster_ssh: byHost,
            cluster_name: process.env.PVE_CLUSTER_NAME?.trim() || "home",
            cluster_first_host: first.host,
            cluster_new_host: second.host,
            cluster_first_name: defaultNode,
            cluster_new_name: second.vars.pve_node_name,
            cluster_restrict_local_lvm:
              process.env.PVE_CLUSTER_RESTRICT_LOCAL_LVM === "confirmed",
            cluster_reservations: reservations,
            cluster_probe_token: randomUUID(),
            cluster_qdevice_host: qdeviceHost,
            cluster_pbs_host_key: pbsHostKey,
          },
          undefined,
          {
            // Held back from the command line and every log: the password logs in to
            // pve-next's API.
            cluster_first_root_password: rootPassword,
          },
        )
      },
      secondHostKey,
    )
  }
}

export default run
