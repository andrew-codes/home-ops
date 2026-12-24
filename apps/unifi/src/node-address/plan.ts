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
  /** The controller client found for each node, by node name; verification reads these again. */
  clients: Record<string, { id: string; mac: string }>
}

/**
 * The number of a canonical dotted IPv4 address. A zero-padded octet ("192.0.2.05") is refused: the
 * controller and the addresses compared as text would spell one address two ways.
 */
const ipv4 = (text: string): number | undefined => {
  const parts = text.split(".")
  if (parts.length !== 4) return undefined
  const octets = parts.map((part) =>
    /^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : NaN,
  )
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

/** True for the network's own address, its broadcast address and the controller's gateway address. */
const reservedInNetwork = (network: UnifiNetwork, address: string): boolean => {
  const [gateway, prefixText] = (network.ip_subnet ?? "").split("/")
  const base = ipv4(gateway ?? "")
  const wanted = ipv4(address)
  if (base === undefined || wanted === undefined) return true
  const size = 2 ** (32 - Number(prefixText))
  const first = Math.floor(base / size) * size
  return wanted === first || wanted === first + size - 1 || wanted === base
}

/** What is wrong with the two addresses before anything is read or written; empty when they are usable. */
const addressProblems = (nodes: NodeAddress[]): string[] => {
  const problems = nodes
    .filter((node) => ipv4(node.address) === undefined)
    .map(
      (node) =>
        `the address of ${node.hostname} is a canonical dotted IPv4 address (four numbers from 0 to 255, no leading zeros)`,
    )
  const numbers = nodes.map((node) => ipv4(node.address))
  if (
    numbers.some(
      (number, index) =>
        number !== undefined && numbers.indexOf(number) !== index,
    )
  ) {
    problems.push("the nodes have two different addresses")
  }
  return problems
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
  const plan: Plan = { checks: [], steps: [], clients: {} }
  const problems = addressProblems(nodes)
  if (problems.length > 0) {
    plan.checks.push(...problems.map((name) => ({ ok: false, name })))
    return plan
  }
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
    // A write goes to a client by its ID, so an ID that is blank or shared by two records
    // would move whichever record the controller resolves it to.
    if (
      typeof client._id !== "string" ||
      client._id === "" ||
      known.filter((other) => other._id === client._id).length !== 1
    ) {
      plan.checks.push({
        ok: false,
        name: `the client named ${label} has one usable ID`,
      })
      continue
    }
    const twin = nodes.find(
      (other) =>
        other !== node &&
        plan.clients[other.hostname] !== undefined &&
        (plan.clients[other.hostname].id === client._id ||
          sameMac(plan.clients[other.hostname].mac, client.mac)),
    )
    if (twin) {
      plan.checks.push({
        ok: false,
        name: `${label} and ${twin.hostname} are two different controller clients (one record matches both names)`,
      })
      continue
    }
    plan.clients[node.hostname] = { id: client._id, mac: client.mac }
    const network = networkOf(networks, node.address)
    if (!network) {
      plan.checks.push({
        ok: false,
        name: `the address of ${label} is inside one of the controller's networks`,
      })
      continue
    }
    if (reservedInNetwork(network, node.address)) {
      plan.checks.push({
        ok: false,
        name: `the address of ${label} is a host address of its network, not the gateway, network or broadcast address`,
      })
      continue
    }
    const holder = known.find(
      (other) =>
        other.use_fixedip === true &&
        other.fixed_ip === node.address &&
        !sameMac(other.mac, client.mac),
    )
    // Two records for one MAC are two answers to who holds the address.
    const sameMacRecord = known.find(
      (other) =>
        other._id !== client._id &&
        sameMac(other.mac, client.mac) &&
        other.use_fixedip === true,
    )
    const user = online.find(
      (other) => other.ip === node.address && !sameMac(other.mac, client.mac),
    )
    if (holder || user || sameMacRecord) {
      plan.checks.push({
        ok: false,
        name: `the address of ${label} is held or in use by no other client, and its MAC has one record`,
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

/**
 * After a write: the client found for each node, the same record and MAC as when it was planned,
 * holds its address on the network of that address, and no other client holds it too. Reads the
 * controller again.
 */
const verifyReservations = (
  known: UnifiKnownClient[],
  networks: UnifiNetwork[],
  nodes: NodeAddress[],
  clients: Plan["clients"],
): Plan["checks"] =>
  nodes.map((node) => {
    const planned = clients[node.hostname]
    const records = known.filter((other) => other._id === planned?.id)
    const [client] = records
    const network = networkOf(networks, node.address)
    const ok =
      records.length === 1 &&
      sameMac(client.mac, planned.mac) &&
      client.use_fixedip === true &&
      client.fixed_ip === node.address &&
      network !== undefined &&
      client.network_id === network._id &&
      !known.some(
        (other) =>
          other._id !== client._id &&
          other.use_fixedip === true &&
          (other.fixed_ip === node.address || sameMac(other.mac, client.mac)),
      )
    return { ok, name: `${node.hostname} has its address reserved` }
  })

export type { NodeAddress, Plan, Step }
export { addressProblems, buildPlan, failed, networkOf, verifyReservations }
