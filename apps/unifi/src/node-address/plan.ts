import type {
  UnifiClientRecord,
  UnifiKnownClient,
  UnifiNetwork,
} from "@ha/unifi-client"

/** A Proxmox VE node whose address the router must hold for it. Both fields come from 1Password. */
type NodeAddress = { hostname: string; address: string }

type Step = {
  summary: string
  clientId: string
  address: string
  networkId: string
}

type Plan = {
  /** One line per node: what the controller shows now. */
  checks: Array<{ ok: boolean; name: string }>
  steps: Step[]
}

const ipv4 = (text: string): number | undefined => {
  const parts = text.split(".")
  if (parts.length !== 4) return undefined
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN))
  if (octets.some((octet) => !(octet >= 0 && octet <= 255))) return undefined
  return octets.reduce((total, octet) => total * 256 + octet, 0)
}

/** The network whose `ip_subnet` (the gateway address and prefix, as UniFi writes it) holds the address. */
const networkOf = (
  networks: UnifiNetwork[],
  address: string,
): UnifiNetwork | undefined => {
  const wanted = ipv4(address)
  if (wanted === undefined) return undefined
  return networks.find((network) => {
    const [gateway, prefixText] = (network.ip_subnet ?? "").split("/")
    const base = ipv4(gateway ?? "")
    const prefix = Number(prefixText)
    if (base === undefined || !(prefix >= 8 && prefix <= 30)) return false
    const size = 2 ** (32 - prefix)
    return Math.floor(wanted / size) === Math.floor(base / size)
  })
}

const sameMac = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase()

const named = (client: UnifiKnownClient, hostname: string): boolean =>
  [client.name, client.hostname].some(
    (value) => value?.toLowerCase() === hostname.toLowerCase(),
  )

/**
 * Decides, per node, whether the router already holds its address for it and what would reserve
 * it. A node is found by its name (the name in the controller or the host name it sent to DHCP),
 * so a reservation is never written for a machine that merely has a similar address.
 */
const buildPlan = (
  known: UnifiKnownClient[],
  online: UnifiClientRecord[],
  networks: UnifiNetwork[],
  nodes: NodeAddress[],
): Plan => {
  const plan: Plan = { checks: [], steps: [] }
  for (const node of nodes) {
    const label = `${node.hostname}`
    const matches = known.filter((client) => named(client, node.hostname))
    if (matches.length !== 1) {
      plan.checks.push({
        ok: false,
        name:
          matches.length === 0
            ? `the controller knows a client named ${label}: it must have been on the network once`
            : `exactly one client is named ${label} (${matches.length} are)`,
      })
      continue
    }
    const [client] = matches
    const network = networkOf(networks, node.address)
    if (!network) {
      plan.checks.push({
        ok: false,
        name: `the address of ${label} is inside one of the controller's networks`,
      })
      continue
    }
    const holder = known.find(
      (other) =>
        other.use_fixedip === true &&
        other.fixed_ip === node.address &&
        !sameMac(other.mac, client.mac),
    )
    const user = online.find(
      (other) => other.ip === node.address && !sameMac(other.mac, client.mac),
    )
    if (holder || user) {
      plan.checks.push({
        ok: false,
        name: `the address of ${label} is held or in use by no other client`,
      })
      continue
    }
    if (
      client.use_fixedip === true &&
      client.fixed_ip === node.address &&
      client.network_id === network._id
    ) {
      plan.checks.push({
        ok: true,
        name: `${label} has its address reserved`,
      })
      continue
    }
    plan.checks.push({
      ok: true,
      name: `${label} can be given its address (${client.mac}) on ${network.name}`,
    })
    plan.steps.push({
      summary: `reserve the address of ${label} for ${client.mac} on ${network.name}`,
      clientId: client._id,
      address: node.address,
      networkId: network._id,
    })
  }
  return plan
}

const failed = (plan: Plan): Plan["checks"] =>
  plan.checks.filter((check) => !check.ok)

/** After a write: every node's client holds its address. Reads the controller again. */
const verifyReservations = (
  known: UnifiKnownClient[],
  networks: UnifiNetwork[],
  nodes: NodeAddress[],
): Plan["checks"] =>
  nodes.map((node) => {
    const matches = known.filter((client) => named(client, node.hostname))
    const network = networkOf(networks, node.address)
    const ok =
      matches.length === 1 &&
      matches[0].use_fixedip === true &&
      matches[0].fixed_ip === node.address &&
      network !== undefined &&
      matches[0].network_id === network._id
    return { ok, name: `${node.hostname} has its address reserved` }
  })

export type { NodeAddress, Plan, Step }
export { buildPlan, failed, networkOf, verifyReservations }
