import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList } from "@ha/ssh-public-keys"
import { randomUUID } from "crypto"
import path from "path"

import { defaultNode, resolveNode } from "./node"
import type { OperatorLogin } from "./operator-identity"
import { withOperatorIdentity } from "./operator-identity"
import { readReservations } from "./reservations"

type ClusterOptions = { mode?: string }

const MODES = ["check", "join"] as const
const THIRD_VOTES = ["qdevice", "two-votes"] as const
const secondNodeItem = "pve-node-2"

const choice = <T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T => {
  const chosen = (value?.trim() || fallback) as T
  if (!allowed.includes(chosen)) {
    throw new Error(`${name} must be one of ${allowed.join(", ")}.`)
  }
  return chosen
}

/**
 * Forms the Proxmox VE cluster of pve-next and the node of the 1Password item pve-node-2
 * (PVE_NODE names another), or checks that it can be formed. Run by the captain only.
 *
 *   nx run pve:cluster-check   read-only: refuses unless the nodes can form the cluster
 *   nx run pve:cluster-join    runs the same check, then creates the cluster on pve-next,
 *                              joins the node and adds the third vote
 *
 * PVE_CLUSTER_NAME (home) cannot be renamed afterwards. PVE_CLUSTER_THIRD_VOTE is qdevice
 * (the PBS VM, the default) or two-votes (pve-next holds two). PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed
 * restricts local-lvm to pve-next when the new node has no LVM-thin pool pve/data.
 * PVE_CLUSTER_RESUME=after-join repeats only what follows a join that already happened.
 * The passwords reach ansible-playbook in its environment (runPlaybook's secretVars), never
 * on a command line.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: ClusterOptions = {},
): Promise<void> => {
  const mode = options.mode as (typeof MODES)[number]
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown mode "${options.mode}"; use ${MODES.join(", ")}.`)
  }
  const item = process.env.PVE_NODE?.trim() || secondNodeItem
  if (item === defaultNode) {
    throw new Error(
      "PVE_NODE names the node that joins pve-next, so it cannot be pve-next.",
    )
  }
  const thirdVote = choice(
    "PVE_CLUSTER_THIRD_VOTE",
    process.env.PVE_CLUSTER_THIRD_VOTE,
    THIRD_VOTES,
    "qdevice",
  )
  const resume = process.env.PVE_CLUSTER_RESUME
  if (resume !== undefined && resume !== "after-join") {
    throw new Error("PVE_CLUSTER_RESUME must be after-join or unset.")
  }

  const first = await resolveNode(configurationApi, {})
  const second = await resolveNode(configurationApi, {
    PVE_NODE: item,
  } as NodeJS.ProcessEnv)
  if (first.host === second.host) {
    throw new Error(
      `The host field of ${item} is the address of pve-next. Each node needs its own address.`,
    )
  }
  logger.info(
    `${mode === "check" ? "Checking" : "Forming"} the cluster of pve-next and ${item}`,
  )

  const rootPassword = await first.rootPassword()
  const operatorKeys = await configurationApi.get("proxmox-ssh-key/public")
  const qdeviceHost =
    thirdVote === "qdevice"
      ? (await configurationApi.get("pbs/ip")).trim()
      : undefined
  if (thirdVote === "qdevice" && !qdeviceHost) {
    throw new Error(
      "The third vote is the PBS VM, but the pbs/ip item in 1Password is empty.",
    )
  }
  const revokes = mode === "join" && qdeviceHost !== undefined
  const playbook = (name: string) =>
    path.join(__dirname, "..", "src", "deploy", name)

  // The cluster root key that pbs:deploy authorized is for the Qdevice setup only. The first
  // login is made before anything else is read, so that every way out of the run after it, an
  // error or SIGINT/SIGTERM included, takes the key away again.
  const keyAfterEarlyFailure =
    "The cluster root key may still be authorized on the PBS VM: run nx run pve:cluster-join again, which takes it away at its end."
  try {
    // One login per node: each has its own control connection and agent socket, so a task
    // for the new node never rides the connection that is open to pve-next.
    await withOperatorIdentity(
      operatorKeys,
      first.host,
      rootPassword,
      async (firstLogin, sshPublicKeys) => {
        if (Object.keys(firstLogin.secretVars).length > 0) {
          throw new Error(
            "pve-next does not accept an operator key yet. Deploy it first (nx run pve:deploy).",
          )
        }
        const revoke = () =>
          runPlaybook(
            playbook("cluster-revoke.yml"),
            [first.host],
            { ...firstLogin.vars, cluster_qdevice_host: qdeviceHost },
            undefined,
            {},
          )
        let revoked = false
        const revokeOnce = async (): Promise<void> => {
          if (!revoked) {
            revoked = true
            await revoke()
          }
        }
        const onSignal = (signal: NodeJS.Signals) => {
          revokeOnce()
            .catch((failure: unknown) =>
              logger.error(
                `The cluster root key could not be taken away from the PBS VM: ${String(failure)}. ${keyAfterEarlyFailure}`,
              ),
            )
            .finally(() => process.kill(process.pid, signal))
        }
        if (revokes) {
          process.once("SIGINT", onSignal)
          process.once("SIGTERM", onSignal)
        }
        try {
          await formCluster(firstLogin, sshPublicKeys)
        } catch (failure) {
          if (revokes) {
            await revokeOnce().catch((revokeFailure: unknown) =>
              logger.error(
                `The cluster root key could not be taken away from the PBS VM: ${String(revokeFailure)}. ${keyAfterEarlyFailure}`,
              ),
            )
          }
          throw failure
        } finally {
          process.removeListener("SIGINT", onSignal)
          process.removeListener("SIGTERM", onSignal)
        }
        if (revokes) {
          await revokeOnce()
        }
      },
    )
  } catch (failure) {
    if (revokes) {
      logger.error(keyAfterEarlyFailure)
    }
    throw failure
  }

  async function formCluster(
    firstLogin: OperatorLogin,
    sshPublicKeys: string[],
  ): Promise<void> {
    const reservations = await readReservations(
      configurationApi,
      [first.host, second.host],
      process.env,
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
            `${item} does not accept an operator key yet. Deploy it first (nx run pve:deploy).`,
          )
        }
        // The playbook's first task sets each node's login on that node (add_host), so a task
        // delegated to a node uses the connection of that node, not of the host that delegates.
        const byHost: Record<string, Record<string, string>> = {
          [first.host]: firstLogin.vars,
          [second.host]: secondLogin.vars,
        }
        await runPlaybook(
          playbook("cluster.yml"),
          [first.host, second.host],
          {
            cluster_ssh: byHost,
            cluster_mode: mode,
            cluster_name: process.env.PVE_CLUSTER_NAME?.trim() || "home",
            cluster_first_host: first.host,
            cluster_new_host: second.host,
            cluster_first_name: defaultNode,
            cluster_new_name: second.vars.pve_node_name,
            cluster_third_vote: thirdVote,
            cluster_resume: resume === "after-join",
            cluster_restrict_local_lvm:
              process.env.PVE_CLUSTER_RESTRICT_LOCAL_LVM === "confirmed",
            cluster_reservations: reservations,
            cluster_probe_token: randomUUID(),
            ...(qdeviceHost ? { cluster_qdevice_host: qdeviceHost } : {}),
          },
          undefined,
          {
            // Held back from the command line and every log: the password logs in to
            // pve-next's API and joins the new node.
            cluster_first_root_password: rootPassword,
            ssh_public_keys: ansibleKeyList(sshPublicKeys),
          },
        )
      },
    )
  }
}

export default run
