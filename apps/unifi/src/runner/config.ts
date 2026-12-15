import { MAC_ANSWER } from "./settings"
import ports from "./ports.json"

interface RunnerPort {
  /** MAC of the switch, as the controller shows it. Not its name: names change. */
  switchMac: string
  /** The port number on that switch, as the UniFi UI shows it. */
  port: number
  /** MACs allowed behind the port: the Mac's own. Optional. */
  expectedMacs?: string[]
}

/** Who may open an SSH session into the runner network. */
interface SshSource {
  label: string
  ips: string[]
}

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/
const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

const normalizeMac = (mac: string): string => mac.trim().toLowerCase()

/**
 * The Mac has one switch port. The list is empty until the captain has chosen
 * it with `nx run unifi:probe`, and there are no defaults on purpose.
 */
const parseRunnerPorts = (input: unknown): RunnerPort[] => {
  const list = (input as { ports?: unknown })?.ports
  if (!Array.isArray(list)) {
    throw new Error('runner ports.json must be an object with a "ports" array.')
  }
  if (list.length > 1) {
    throw new Error("The runner network has one port, for the Mac.")
  }
  return list.map((entry: Record<string, unknown>) => {
    if (
      typeof entry.switchMac !== "string" ||
      !MAC.test(normalizeMac(entry.switchMac))
    ) {
      throw new Error(
        "ports[0].switchMac must be a MAC like ac:8b:a9:00:00:01.",
      )
    }
    if (!Number.isInteger(entry.port) || (entry.port as number) < 1) {
      throw new Error("ports[0].port must be a port number of 1 or more.")
    }
    const expectedMacs = entry.expectedMacs
    if (
      expectedMacs !== undefined &&
      (!Array.isArray(expectedMacs) ||
        !expectedMacs.every(
          (mac) => typeof mac === "string" && MAC.test(normalizeMac(mac)),
        ))
    ) {
      throw new Error("ports[0].expectedMacs must be a list of MACs.")
    }
    return {
      switchMac: normalizeMac(entry.switchMac),
      port: entry.port as number,
      ...(expectedMacs
        ? { expectedMacs: (expectedMacs as string[]).map(normalizeMac) }
        : {}),
    }
  })
}

const loadRunnerPorts = (): RunnerPort[] => parseRunnerPorts(ports)

const ipList = (label: string, value: string | undefined): string[] => {
  const ips = (value ?? "")
    .split(",")
    .map((ip) => ip.trim())
    .filter((ip) => ip !== "")
  for (const ip of ips) {
    if (!IPV4.test(ip)) {
      throw new Error(`${label} has "${ip}", which is not an IPv4 address.`)
    }
  }
  return ips
}

/**
 * The three places that may SSH into the Mac: the cluster node (the launcher
 * runs there), firstmate for setup, and, when the Mac is shared, the
 * captain's own computers. The addresses come from configuration and the
 * environment, never from the repository.
 */
const parseSshSources = (input: {
  clusterIp: string
  firstmateIp: string
  captainIps: string | undefined
}): SshSource[] => {
  const sources: SshSource[] = [
    { label: "the cluster node", ips: ipList("k8s/ip", input.clusterIp) },
    { label: "firstmate", ips: ipList("firstmate-vm/ip", input.firstmateIp) },
  ]
  if (MAC_ANSWER === "own-shared") {
    const captain = ipList("RUNNER_CAPTAIN_IPS", input.captainIps)
    if (captain.length === 0) {
      throw new Error(
        "RUNNER_CAPTAIN_IPS is empty. The Mac is shared, so the captain's own computers need SSH in: set it to their addresses, comma separated.",
      )
    }
    sources.push({ label: "the captain's computers", ips: captain })
  }
  for (const source of sources) {
    if (source.ips.length === 0) {
      throw new Error(`The address of ${source.label} is empty.`)
    }
  }
  return sources
}

export type { RunnerPort, SshSource }
export {
  IPV4,
  loadRunnerPorts,
  normalizeMac,
  parseRunnerPorts,
  parseSshSources,
}
