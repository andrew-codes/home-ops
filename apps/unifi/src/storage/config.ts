import ports from "./ports.json"

type PortRole = "nas-nic2" | "pve-spare" | "pve-node-2-spare"

interface PortTarget {
  /** Which end of the storage link plugs in here. */
  role: PortRole
  /** MAC of the switch, as the controller shows it. Not its name: names change. */
  switchMac: string
  /** The port number on that switch, as the UniFi UI shows it. */
  port: number
  /**
   * MACs that may be seen behind the port once it is cabled (the NAS NIC 2,
   * the k8s-main storage vNIC). Optional. When set, any other client on the
   * port fails the check.
   */
  expectedMacs?: string[]
}

const ROLES: PortRole[] = ["nas-nic2", "pve-spare", "pve-node-2-spare"]
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/

const normalizeMac = (mac: string): string => mac.trim().toLowerCase()

/**
 * Checks the port list. An empty list means the plan covers the network only.
 * A list with any entry must name every end that carries the storage VLAN: the
 * NAS, pve-next's spare port and pve-node-2's spare port. A storage VLAN with
 * one end is not a link. There are no defaults on purpose.
 */
const parsePortTargets = (input: unknown): PortTarget[] => {
  const list = (input as { ports?: unknown })?.ports
  if (!Array.isArray(list)) {
    throw new Error('ports.json must be an object with a "ports" array.')
  }
  const targets = list.map((entry: Record<string, unknown>, index) => {
    const where = `ports[${index}]`
    if (!ROLES.includes(entry.role as PortRole)) {
      throw new Error(`${where}.role must be one of ${ROLES.join(", ")}.`)
    }
    if (
      typeof entry.switchMac !== "string" ||
      !MAC.test(normalizeMac(entry.switchMac))
    ) {
      throw new Error(
        `${where}.switchMac must be a MAC like ac:8b:a9:00:00:01.`,
      )
    }
    if (!Number.isInteger(entry.port) || (entry.port as number) < 1) {
      throw new Error(`${where}.port must be a port number of 1 or more.`)
    }
    const expectedMacs = entry.expectedMacs
    if (
      expectedMacs !== undefined &&
      (!Array.isArray(expectedMacs) ||
        !expectedMacs.every(
          (mac) => typeof mac === "string" && MAC.test(normalizeMac(mac)),
        ))
    ) {
      throw new Error(`${where}.expectedMacs must be a list of MACs.`)
    }
    return {
      role: entry.role as PortRole,
      switchMac: normalizeMac(entry.switchMac as string),
      port: entry.port as number,
      ...(expectedMacs
        ? { expectedMacs: (expectedMacs as string[]).map(normalizeMac) }
        : {}),
    }
  })

  if (targets.length > 0) {
    for (const role of ROLES) {
      if (targets.filter((target) => target.role === role).length !== 1) {
        throw new Error(
          `ports.json needs exactly one "${role}" entry when it lists any port.`,
        )
      }
    }
    const seen = new Set<string>()
    for (const target of targets) {
      const key = `${target.switchMac}/${target.port}`
      if (seen.has(key)) {
        throw new Error(`Port ${key} is listed twice.`)
      }
      seen.add(key)
    }
  }
  return targets
}

const loadPortTargets = (): PortTarget[] => parsePortTargets(ports)

export type { PortRole, PortTarget }
export { loadPortTargets, normalizeMac, parsePortTargets }
