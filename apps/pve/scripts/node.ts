import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

/**
 * Which Proxmox VE node a target configures. Without PVE_NODE it is pve-next, read from
 * the pve-next 1Password item exactly as before. PVE_NODE names the 1Password item of
 * another node (pve-node-2): its `hostname` field is the node's name, `host` the address
 * the play connects to and `password` its root password. None of them is written down in
 * the repository.
 *
 * PVE_NODE_ADDRESSING=static pins the node's current address and gateway in
 * /etc/network/interfaces from the item's `address` (IPv4 with prefix length) and
 * `gateway` fields. Without it the node keeps DHCP, with a router reservation.
 */
const defaultNode = "pve-next"

const hostnamePattern = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
const ipv4 = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)"
const addressPattern = new RegExp(`^(${ipv4}(?:\\.${ipv4}){3})/([0-9]|[12]\\d|3[0-2])$`)
const gatewayPattern = new RegExp(`^${ipv4}(?:\\.${ipv4}){3}$`)

type PveNode = {
  /** The 1Password item and the node's identity in logs. */
  item: string
  host: string
  /** Extra vars for the playbook; empty for pve-next, so its run is what it always was. */
  vars: Record<string, unknown>
  /** The root password, read only when the caller asks for it. */
  rootPassword: () => Promise<string>
}

type NodeOptions = {
  /** Read the node's static network fields when PVE_NODE_ADDRESSING=static. */
  network: boolean
}

const read = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: string,
): Promise<string> =>
  (
    await (configurationApi.get as (name: string) => Promise<string>)(name)
  ).trim()

const resolveNode = async (
  configurationApi: ConfigurationApi<Configuration>,
  env: NodeJS.ProcessEnv,
  options: NodeOptions = { network: false },
): Promise<PveNode> => {
  const requested = env.PVE_NODE?.trim()
  const addressing = env.PVE_NODE_ADDRESSING?.trim()
  if (addressing && addressing !== "static" && addressing !== "dhcp") {
    throw new Error(
      `PVE_NODE_ADDRESSING "${addressing}" is not "static" or "dhcp".`,
    )
  }

  if (!requested || requested === defaultNode) {
    if (addressing === "static") {
      throw new Error(
        "PVE_NODE_ADDRESSING=static needs PVE_NODE: pve-next keeps its DHCP address.",
      )
    }
    return {
      item: defaultNode,
      host: await read(configurationApi, "pve-next/host"),
      vars: {},
      rootPassword: () => read(configurationApi, "pve-next/password"),
    }
  }

  const known = configurationApi
    .getNames()
    .filter((name) => name.endsWith("/hostname") && name.startsWith("pve-node-"))
    .map((name) => name.slice(0, -"/hostname".length))
  if (!known.includes(requested)) {
    throw new Error(
      `PVE_NODE "${requested}" is not a node this repository reads from 1Password. Known: ${known.join(", ") || "none"}.`,
    )
  }

  const hostname = await read(configurationApi, `${requested}/hostname`)
  if (!hostnamePattern.test(hostname)) {
    throw new Error(
      `The hostname field of the ${requested} item is not a host name.`,
    )
  }
  const host = await read(configurationApi, `${requested}/host`)
  if (!host) {
    throw new Error(`The host field of the ${requested} item is empty.`)
  }

  const vars: Record<string, unknown> = {
    pve_node_profile: "member",
    pve_node_name: hostname,
  }
  if (options.network && addressing === "static") {
    const address = await read(configurationApi, `${requested}/address`)
    const gateway = await read(configurationApi, `${requested}/gateway`)
    const match = addressPattern.exec(address)
    if (!match) {
      throw new Error(
        `The address field of the ${requested} item is not an IPv4 address with a prefix length.`,
      )
    }
    if (!gatewayPattern.test(gateway)) {
      throw new Error(
        `The gateway field of the ${requested} item is not an IPv4 address.`,
      )
    }
    if (match[1] !== host) {
      throw new Error(
        `The address field of the ${requested} item must hold the address in its host field: the play connects through it and does not move a node to another address.`,
      )
    }
    Object.assign(vars, {
      pve_network_mode: "static",
      pve_static_address: address,
      pve_static_gateway: gateway,
    })
  }

  return {
    item: requested,
    host,
    vars,
    rootPassword: () => read(configurationApi, `${requested}/password`),
  }
}

export type { PveNode }
export { defaultNode, resolveNode }
