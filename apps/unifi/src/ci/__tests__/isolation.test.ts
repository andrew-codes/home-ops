// Intent (the captain's ask): block CI by name from the Gateway, Internal,
// storage, Mac runner, VPN and every other zone, so no path relies on the
// router's default; allow CI to the internet on any port; allow SSH and the
// Kubernetes API in from the MacBook Pro only, and the metric ports in from
// k8s-main only.
import type { FirewallPolicyBody, FirewallZone } from "@ha/unifi-client"

import { PRIVATE_RANGES } from "../../runner/settings"
import { wantedFor } from "../plan"

const zone = (id: string, name: string, key?: string): FirewallZone => ({
  _id: id,
  name,
  ...(key ? { zone_key: key } : {}),
})

const ZONES = [
  zone("internal", "Internal", "internal"),
  zone("external", "External", "external"),
  zone("gateway", "Gateway", "gateway"),
  zone("vpn", "Vpn", "vpn"),
  zone("hotspot", "Hotspot", "hotspot"),
  zone("dmz", "Dmz", "dmz"),
  zone("runners", "Runners"),
  zone("added-later", "Cameras"),
  zone("ci", "CI"),
]

const MACBOOK = "10.9.0.20"
const K8S = "10.9.0.10"
const OTHER = "10.9.0.99"
const PUBLIC = "203.0.113.7"

interface Connection {
  from: { zone: string; ip: string }
  to: { zone: string; ip: string; port: number }
  protocol: "tcp" | "udp" | "icmp"
  family: "IPV4" | "IPV6"
  state: "NEW" | "INVALID"
}

const toNumber = (ip: string): number =>
  ip.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0)

const inRange = (ip: string, range: string): boolean => {
  const [base, bits] = range.split("/") as [string, string | undefined]
  const size = 2 ** (32 - Number(bits ?? 32))
  return Math.floor(toNumber(ip) / size) === Math.floor(toNumber(base) / size)
}

const matches = (policy: FirewallPolicyBody, c: Connection): boolean => {
  const end = (
    side: "source" | "destination",
    at: { zone: string; ip: string },
  ) => {
    const want = policy[side]
    if (want?.zone_id !== at.zone) {
      return false
    }
    return (
      want.matching_target === "ANY" ||
      (want.ips ?? []).some((range) => inRange(at.ip, range))
    )
  }
  const port = policy.destination
  return (
    policy.enabled === true &&
    (policy.ip_version === "BOTH" || policy.ip_version === c.family) &&
    (policy.protocol === "all" || policy.protocol === c.protocol) &&
    (policy.connection_state_type === "ALL" ||
      (policy.connection_states as string[]).includes(c.state)) &&
    end("source", c.from) &&
    end("destination", c.to) &&
    (port?.port_matching_type !== "SPECIFIC" ||
      (c.protocol !== "icmp" &&
        String(port.port).split(",").includes(String(c.to.port))))
  )
}

/** The first matching policy wins; `undefined` is left to the router's default. */
const decide = (
  policies: FirewallPolicyBody[],
  connection: Connection,
): string | undefined =>
  policies.find((policy) => matches(policy, connection))?.action

/** The captain's words, not the policies: what may open a new connection. */
const mayOpen = (c: Connection): boolean => {
  const isPrivate = [...PRIVATE_RANGES].some((range) => inRange(c.to.ip, range))
  if (c.from.zone === "ci") {
    return c.to.zone === "external" && c.family === "IPV4" && !isPrivate
  }
  if (
    c.from.zone !== "internal" ||
    c.family !== "IPV4" ||
    c.protocol !== "tcp"
  ) {
    return false
  }
  return (
    (c.from.ip === MACBOOK && (c.to.port === 22 || c.to.port === 6443)) ||
    (c.from.ip === K8S && (c.to.port === 9100 || c.to.port === 30080))
  )
}

/** Every new connection into or out of CI over these addresses and ports. */
const connections = (): Connection[] => {
  const others = ZONES.filter((entry) => entry._id !== "ci").map((z) => z._id)
  // A public address, one in each private range, storage's and a home device's.
  const destinations = [
    PUBLIC,
    "8.8.8.8",
    "10.9.0.30",
    "172.16.4.4",
    "192.168.20.1",
    "192.168.40.101",
    "100.100.1.1",
    "169.254.1.1",
  ]
  const ports = [22, 53, 80, 443, 3493, 6443, 8006, 8123, 9100, 30080]
  const kinds = (["tcp", "udp", "icmp"] as const).flatMap((protocol) =>
    (["IPV4", "IPV6"] as const).flatMap((family) =>
      (["NEW", "INVALID"] as const).map((state) => ({
        protocol,
        family,
        state,
      })),
    ),
  )
  return others.flatMap((other) =>
    kinds.flatMap((kind) =>
      ports.flatMap((port) => [
        ...destinations.map((ip) => ({
          ...kind,
          from: { zone: "ci", ip: "192.168.50.10" },
          to: { zone: other, ip, port },
        })),
        ...[MACBOOK, K8S, OTHER].map((ip) => ({
          ...kind,
          from: { zone: other, ip },
          to: { zone: "ci", ip: "192.168.50.10", port },
        })),
      ]),
    ),
  )
}

const wanted = () =>
  wantedFor(ZONES, {
    macbook: [MACBOOK],
    k8sMain: [K8S],
  }) as FirewallPolicyBody[]

describe("who may open a connection into or out of CI", () => {
  test("every new connection is decided by a named policy, and only the asked ones are allowed", () => {
    const policies = wanted()
    const all = connections()

    const wrong = all.filter((connection) => {
      const action = decide(policies, connection)
      return action !== (mayOpen(connection) ? "ALLOW" : "BLOCK")
    })

    expect(all.length).toBeGreaterThan(10000)
    expect(wrong.slice(0, 5)).toEqual([])
  })

  test("replies to the MacBook Pro and k8s-main are not blocked on the way back", () => {
    const reply = {
      from: { zone: "ci", ip: "192.168.50.10" },
      to: { zone: "internal", ip: MACBOOK, port: 50000 },
      protocol: "tcp" as const,
      family: "IPV4" as const,
      state: "ESTABLISHED" as unknown as "NEW",
    }

    expect(decide(wanted(), reply)).toBeUndefined()
  })

  test.each([
    "Internal",
    "External",
    "Gateway",
    "Vpn",
    "Hotspot",
    "Dmz",
    "Runners",
    "Cameras",
  ])("blocks CI and %s from each other by name", (name) => {
    const policies = wanted()

    for (const suffix of [`block to ${name}`, `block from ${name}`]) {
      expect(
        policies.find((policy) => policy.name === `CI network - ${suffix}`)
          ?.action,
      ).toBe("BLOCK")
    }
  })

  test("blocks the storage network by name", () => {
    const policy = wanted().find(
      (entry) => entry.name === "CI network - block storage",
    )

    expect(policy?.action).toBe("BLOCK")
    expect(policy?.destination?.ips).toEqual(["192.168.20.0/29"])
  })
})
