import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/**
 * Which Proxmox VE node a target configures. Without PVE_NODE it is pve-next, read from
 * the pve-next 1Password item exactly as before. PVE_NODE names the 1Password item of
 * another node (pve-node-2): its `hostname` field is the node's name, `host` the address
 * the play connects to and `password` its root password. None of them is written down in
 * the repository. The node keeps the address its router reservation gives it.
 */
const defaultNode = "pve-next"

const hostnamePattern = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
// One address or one DNS name: the play takes the value as a single inventory host, and a
// comma, space or range in it would select several hosts.
const hostPattern = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/

type PveNode = {
  /** The 1Password item and the node's identity in logs. */
  item: string
  host: string
  /** Extra vars for the playbook; empty for pve-next, so its run is what it always was. */
  vars: Record<string, unknown>
  /** The root password, exactly as saved, read only when the caller asks for it. */
  rootPassword: () => Promise<string>
  /** The node's verified public host key, which the cluster commands pin. */
  sshHostKey: () => Promise<string>
}

/** An explicitly blank PVE_NODE is a mistake, never a request for pve-next. */
const selectedNode = (env: NodeJS.ProcessEnv): string | undefined => {
  if (env.PVE_NODE === undefined) return undefined
  const requested = env.PVE_NODE.trim()
  if (!requested) {
    throw new Error(
      "PVE_NODE is set but empty. Unset it for pve-next, or name the 1Password item of the node.",
    )
  }
  return requested
}

/**
 * For the targets that only make sense on pve-next (GPU passthrough, and the storage guard, which
 * repairs only the I226-V): they always act on the pve-next item, so a PVE_NODE naming another node
 * would be ignored and the change would land on pve-next instead. The storage bridge, probe and
 * verify follow PVE_NODE and do not use this.
 */
const requirePveNext = (env: NodeJS.ProcessEnv, target: string): void => {
  const requested = selectedNode(env)
  if (requested !== undefined && requested !== defaultNode) {
    throw new Error(
      `${target} only configures ${defaultNode}, but PVE_NODE selects ${requested}. Unset PVE_NODE.`,
    )
  }
}

const trimmed = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: string,
): Promise<string> =>
  (
    await (configurationApi.get as (name: string) => Promise<string>)(name)
  ).trim()

const resolveNode = async (
  configurationApi: ConfigurationApi<Configuration>,
  env: NodeJS.ProcessEnv,
): Promise<PveNode> => {
  const requested = selectedNode(env)

  if (requested === undefined || requested === defaultNode) {
    const get = configurationApi.get as (name: string) => Promise<string>
    return {
      item: defaultNode,
      host: await get("pve-next/host"),
      vars: {},
      rootPassword: () => get("pve-next/password"),
      sshHostKey: async () => (await get("pve-next/ssh-host-key")).trim(),
    }
  }

  const known = configurationApi
    .getNames()
    .filter(
      (name) => name.endsWith("/hostname") && name.startsWith("pve-node-"),
    )
    .map((name) => name.slice(0, -"/hostname".length))
  if (!known.includes(requested)) {
    throw new Error(
      `PVE_NODE "${requested}" is not a node this repository reads from 1Password. Known: ${known.join(", ") || "none"}.`,
    )
  }

  const hostname = await trimmed(configurationApi, `${requested}/hostname`)
  if (!hostnamePattern.test(hostname)) {
    throw new Error(
      `The hostname field of the ${requested} item is not a host name.`,
    )
  }
  // A member item that names pve-next would pass every identity check against the existing node.
  if (hostname.toLowerCase() === defaultNode) {
    throw new Error(
      `The hostname field of the ${requested} item names ${defaultNode}, the existing node. A new node needs a name of its own.`,
    )
  }
  const host = await trimmed(configurationApi, `${requested}/host`)
  if (!hostPattern.test(host)) {
    throw new Error(
      `The host field of the ${requested} item is not a single address or host name.`,
    )
  }

  const get = configurationApi.get as (name: string) => Promise<string>
  return {
    item: requested,
    host,
    vars: {
      pve_node_profile: "member",
      pve_node_name: hostname,
      pve_node_item: requested,
    },
    rootPassword: () => get(`${requested}/password`),
    sshHostKey: async () => (await get(`${requested}/ssh-host-key`)).trim(),
  }
}

export type { PveNode }
export { defaultNode, requirePveNext, resolveNode }
