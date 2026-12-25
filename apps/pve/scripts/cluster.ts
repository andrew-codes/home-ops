import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import {
  ansibleKeyList,
  parseHostKey,
  withPinnedPasswordLogin,
} from "@ha/ssh-public-keys"
import { randomUUID } from "crypto"
import path from "path"

import { defaultNode, resolveNode } from "./node"
import type { OperatorLogin } from "./operator-identity"
import { withOperatorIdentity } from "./operator-identity"
import { readReservations, readRouterPin } from "./reservations"

type ClusterOptions = { mode?: string }

const secondNodeItem = "pve-node-2"
const deployPath = path.join(__dirname, "..", "src", "deploy")

const interrupted =
  "A command it had started on a node may still be finishing there, so wait five minutes and run the join again: it finishes what was started, or names what to undo first."

/**
 * Runs `form`, and however it ends runs `revoke` after it. An interrupt (Ctrl-C, or the signal nx
 * passes on) aborts the signal `form` was given and does not end this process, so `revoke` starts only
 * once the play has stopped. `revoke` has to be uninterruptible: nx kills this process five seconds
 * after a Ctrl-C. A closed terminal is an interrupt whose first line of output cannot be written any
 * more, which ends a Node process that does not listen for that error.
 */
const formThenRevoke = async (
  form: (signal: AbortSignal) => Promise<void>,
  revoke: () => Promise<void>,
): Promise<void> => {
  const stopped = new AbortController()
  const names = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  const stop = (name: NodeJS.Signals): void => {
    if (stopped.signal.aborted) return
    // Said at once and in full: nx ends within a second of a Ctrl-C and shows nothing after that,
    // while this process goes on until the key is gone.
    logger.warn(
      `${name}: stopping the join, then taking the setup key away from the PBS VM. That goes on for a few seconds, even when nx has already ended. ${interrupted}`,
    )
    stopped.abort(new Error(`The join was interrupted. ${interrupted}`))
  }
  const outputs = [process.stdout, process.stderr]
  const lostOutput = (): void => {}
  for (const name of names) process.on(name, stop)
  for (const output of outputs) output.on("error", lostOutput)
  try {
    const failures: string[] = []
    await form(stopped.signal).catch((error: unknown) => {
      failures.push(error instanceof Error ? error.message : String(error))
    })
    await revoke().catch(() => {
      failures.push(
        "The setup key was not shown to be gone from the PBS VM. If this join added it, it stops working by itself 15 minutes after that. Take it away now with: yarn nx run pbs:deploy-qdevice",
      )
    })
    if (failures.length > 0) throw new Error(failures.join("\n"))
  } finally {
    for (const name of names) process.off(name, stop)
    for (const output of outputs) output.off("error", lostOutput)
  }
}

/**
 * The Proxmox VE cluster of pve-next and the node of the 1Password item pve-node-2 (PVE_NODE names
 * another), with the PBS VM as the third vote. Run by the captain only.
 *
 *   nx run pve:cluster-check   read-only: refuses unless the nodes can form the cluster
 *   nx run pve:cluster-join    the same checks, then forms the cluster; run it again to finish one
 *                              that was interrupted
 *
 * PVE_CLUSTER_NAME (home) cannot be renamed afterwards. PVE_CLUSTER_RESTRICT_LOCAL_LVM=confirmed
 * accepts that local-lvm is restricted to pve-next when the new node has no LVM-thin pool pve/data.
 * The passwords reach ansible-playbook in its environment (runPlaybook's secretVars), never on a
 * command line.
 */
const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  options: ClusterOptions = {},
): Promise<void> => {
  const { mode } = options
  if (mode !== "check" && mode !== "join") {
    throw new Error(`Unknown mode "${mode}"; use check or join.`)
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
  const pbsUser = (await configurationApi.get("pbs/username")).trim()
  const pbsPassword = await configurationApi.get("pbs/password")
  const rootPassword = await first.rootPassword()

  const accepted = (login: OperatorLogin, name: string): OperatorLogin => {
    // Both nodes are reached with the operator key: a node that still takes only the
    // password has not been deployed, and a deploy comes first. A node in the middle of
    // `pvecm add` takes no key either, for as long as its cluster file system restarts.
    if (Object.keys(login.secretVars).length > 0) {
      throw new Error(
        `${name} does not accept an operator key. If a join was interrupted in the last minutes, wait five minutes and run the join again. Otherwise deploy the node first (yarn nx run pve:deploy).`,
      )
    }
    return login
  }

  const playCluster = (
    pbsLogin: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<void> =>
    withOperatorIdentity(
      operatorKeys,
      first.host,
      rootPassword,
      async (firstLogin, keys) => {
        accepted(firstLogin, "pve-next")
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
            accepted(secondLogin, item)
            await runPlaybook(
              path.join(deployPath, "cluster.yml"),
              [first.host, second.host],
              {
                cluster_mode: mode,
                // The playbook's first task sets each node's login on that node (add_host), so a
                // task delegated to a node uses the connection of that node, not of the host that
                // delegates.
                cluster_ssh: {
                  [first.host]: firstLogin.vars,
                  [second.host]: secondLogin.vars,
                },
                cluster_pbs_login: pbsLogin,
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
                cluster_first_host_key: firstHostKey,
                cluster_new_host_key: secondHostKey,
              },
              undefined,
              {
                // Held back from the command line and every log: root's password logs in to
                // pve-next's API and joins the new node to it, the other to the PBS VM.
                cluster_first_root_password: rootPassword,
                cluster_pbs_password: pbsPassword,
                ssh_public_keys: ansibleKeyList(keys),
              },
              { signal },
            )
          },
          secondHostKey,
        )
      },
      firstHostKey,
    )

  logger.info(
    mode === "check"
      ? `Checking the cluster of pve-next and ${item}`
      : `Joining ${item} to the cluster of pve-next`,
  )
  await withPinnedPasswordLogin(
    `${pbsUser}@${qdeviceHost}`,
    pbsHostKey,
    async (sshVars) => {
      const pbsLogin = { ...sshVars, ansible_user: pbsUser }
      if (mode === "check") return playCluster(pbsLogin)
      return formThenRevoke(
        (signal) => playCluster(pbsLogin, signal),
        () =>
          runPlaybook(
            path.join(deployPath, "cluster-revoke.yml"),
            [qdeviceHost],
            pbsLogin,
            undefined,
            { ansible_password: pbsPassword },
            { uninterruptible: true },
          ),
      )
    },
  )
}

export default run
