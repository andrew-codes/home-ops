import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { ansibleKeyList, parseHostKey } from "@ha/ssh-public-keys"
import { randomUUID } from "crypto"
import { mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"

import type { PveNode } from "./node"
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
  // The three machines' host keys, verified at their consoles and kept in 1Password: every
  // connection of the run refuses any other key, so a rebuilt machine is refused until its new
  // key is saved (README, "Forming the cluster").
  const hostKeyOf = (name: string, value: string): string => {
    try {
      return parseHostKey(value)
    } catch {
      throw new Error(
        `The ${name} host key in 1Password is empty or not one public key line (ssh-ed25519 AAAA...). Read it at the console, see the README, and save it before the cluster commands run.`,
      )
    }
  }
  const pbsHostKey =
    qdeviceHost !== undefined
      ? hostKeyOf("pbs", await configurationApi.get("pbs/ssh-host-key"))
      : undefined
  const revokes = mode === "join" && qdeviceHost !== undefined
  const playbook = (name: string) =>
    path.join(__dirname, "..", "src", "deploy", name)

  // The grant that pbs:deploy wrote for the Qdevice setup is taken away from the PBS VM itself,
  // with the PBS VM's own password and its verified host key, so it needs neither node to work.
  // The cleanup is armed before any node is touched: a failure of any kind, an interrupt
  // included, ends in it.
  const revokeGrant = async (): Promise<void> => {
    const directory = await mkdtemp(path.join(tmpdir(), "pve-cluster-revoke-"))
    try {
      const knownHosts = path.join(directory, "known_hosts")
      await writeFile(knownHosts, `${qdeviceHost} ${pbsHostKey}\n`, {
        mode: 0o600,
      })
      await runPlaybook(
        playbook("cluster-revoke.yml"),
        [qdeviceHost as string],
        {
          ansible_user: await configurationApi.get("pbs/username"),
          ansible_host_key_checking: "true",
          ansible_ssh_common_args: `-o PreferredAuthentications=password -o PubkeyAuthentication=no -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${knownHosts} -o GlobalKnownHostsFile=/dev/null -o VerifyHostKeyDNS=no`,
          ansible_ssh_password_mechanism: "sshpass",
        },
        undefined,
        { ansible_password: await configurationApi.get("pbs/password") },
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  // One cleanup for every way out: a second path waits for the one already running.
  let cleanup: Promise<void> | undefined
  const revokeOnce = (): Promise<void> => (cleanup ??= revokeGrant())
  const grantLeft =
    "The cluster setup grant may still be on the PBS VM: run nx run pve:cluster-join again, or remove the line marked home-ops-cluster-setup from its /root/.ssh/authorized_keys at its console."
  const logRevokeFailure = (failure: unknown) =>
    logger.error(
      `The setup grant could not be taken away from the PBS VM: ${String(failure)}. ${grantLeft}`,
    )
  const onSignal = (signal: NodeJS.Signals) => {
    revokeOnce()
      .catch(logRevokeFailure)
      .finally(() => {
        process.removeListener("SIGINT", onSignal)
        process.removeListener("SIGTERM", onSignal)
        process.kill(process.pid, signal)
      })
  }
  if (revokes) {
    process.on("SIGINT", onSignal)
    process.on("SIGTERM", onSignal)
  }
  try {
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
    const firstHostKey = hostKeyOf("pve-next", await first.sshHostKey())
    const secondHostKey = hostKeyOf(item, await second.sshHostKey())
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
        await formCluster(
          first,
          second,
          secondHostKey,
          firstLogin,
          sshPublicKeys,
          rootPassword,
        )
      },
      firstHostKey,
    )
    // The listeners stay until this has finished, so a signal during it still waits for it.
    if (revokes) {
      await revokeOnce()
    }
  } catch (failure) {
    if (revokes) {
      await revokeOnce().catch(logRevokeFailure)
    }
    throw failure
  } finally {
    process.removeListener("SIGINT", onSignal)
    process.removeListener("SIGTERM", onSignal)
  }

  async function formCluster(
    first: PveNode,
    second: PveNode,
    secondHostKey: string,
    firstLogin: OperatorLogin,
    sshPublicKeys: string[],
    rootPassword: string,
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
            ...(qdeviceHost
              ? {
                  cluster_qdevice_host: qdeviceHost,
                  cluster_pbs_host_key: pbsHostKey,
                }
              : {}),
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
      secondHostKey,
    )
  }
}

export default run
