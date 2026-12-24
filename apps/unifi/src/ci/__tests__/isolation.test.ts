// Intent (the captain's ask): block CI by name from the Gateway, Internal,
// storage, Mac runner, VPN and every other zone, so no path relies on the
// router's default; allow CI to the internet on any port; allow SSH and the
// Kubernetes API in from the MacBook Pro only, and the metric ports in from
// k8s-main only.
import type { FirewallPolicyBody } from "@ha/unifi-client"

import { run } from "../run"
import { NODE, fakeController } from "../test-support/controller"

/** Zones beside the in-memory controller's own, one of them unheard of. */
const MORE_ZONES = [
  { _id: "z-hot", name: "Hotspot", zone_key: "hotspot", network_ids: [] },
  { _id: "z-run", name: "Runners", network_ids: [] },
  { _id: "z-cam", name: "Cameras", network_ids: [] },
]

const ZONE_NAMES = [
  "Internal",
  "External",
  "Gateway",
  "Vpn",
  "Dmz",
  ...MORE_ZONES.map((zone) => zone.name),
]

const MACBOOK = "10.9.0.20"
const K8S = "10.9.0.10"
const OTHER = "10.9.0.99"
const PUBLIC = ["203.0.113.7", "8.8.8.8"]
/**
 * Both ends of each private range, storage and a home device. Typed here, not
 * taken from the ranges the policies are built from.
 */
const HOME = [
  "10.0.0.1",
  "10.255.255.254",
  "172.16.0.1",
  "172.31.255.254",
  "192.168.0.1",
  "192.168.20.1",
  "192.168.40.101",
  "192.168.255.254",
  "100.64.0.1",
  "100.127.255.254",
  "169.254.1.1",
]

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
const mayOpen = (
  c: Connection,
  zones: { ci: string; internal: string; external: string },
): boolean => {
  if (c.from.zone === zones.ci) {
    return (
      c.to.zone === zones.external &&
      c.family === "IPV4" &&
      PUBLIC.includes(c.to.ip)
    )
  }
  if (
    c.from.zone !== zones.internal ||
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
const connections = (others: string[], ci: string): Connection[] => {
  const destinations = [...PUBLIC, ...HOME]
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
          from: { zone: ci, ip: "192.168.50.10" },
          to: { zone: other, ip, port },
        })),
        ...[MACBOOK, K8S, OTHER].map((ip) => ({
          ...kind,
          from: { zone: other, ip },
          to: { zone: ci, ip: "192.168.50.10", port },
        })),
      ]),
    ),
  )
}

/**
 * What the controller holds after an apply, in the order it evaluates it.
 */
const applied = async () => {
  const controller = fakeController()
  controller.state.zones.push(...structuredClone(MORE_ZONES))
  await run("apply", {
    session: controller.session,
    sources: { macbook: [MACBOOK], k8sMain: [K8S] },
    node: NODE,
    env: { UNIFI_CI: "apply" },
    out: () => undefined,
  })
  const policies = [...controller.state.policies].sort(
    (a, b) => a.index - b.index,
  ) as unknown as FirewallPolicyBody[]
  const zoneId = (name: string): string =>
    controller.state.zones.find((zone) => zone.name === name)?._id ?? ""
  return { policies, zoneId }
}

describe("who may open a connection into or out of CI", () => {
  test("every new connection is decided by a stored policy, and only the asked ones are allowed", async () => {
    const { policies, zoneId } = await applied()
    const ids = {
      ci: zoneId("CI"),
      internal: zoneId("Internal"),
      external: zoneId("External"),
    }
    const all = connections(ZONE_NAMES.map(zoneId), ids.ci)

    const wrong = all.filter(
      (connection) =>
        decide(policies, connection) !==
        (mayOpen(connection, ids) ? "ALLOW" : "BLOCK"),
    )

    expect(all.length).toBeGreaterThan(10000)
    expect(wrong.slice(0, 5)).toEqual([])
  })

  test("replies to the MacBook Pro and k8s-main are not blocked on the way back", async () => {
    const { policies, zoneId } = await applied()
    const reply = {
      from: { zone: zoneId("CI"), ip: "192.168.50.10" },
      to: { zone: zoneId("Internal"), ip: MACBOOK, port: 50000 },
      protocol: "tcp" as const,
      family: "IPV4" as const,
      state: "ESTABLISHED" as unknown as "NEW",
    }

    expect(decide(policies, reply)).toBeUndefined()
  })

  test("replies from the internet are not blocked on the way back", async () => {
    const { policies, zoneId } = await applied()
    const reply = {
      from: { zone: zoneId("External"), ip: PUBLIC[0] as string },
      to: { zone: zoneId("CI"), ip: "192.168.50.10", port: 50000 },
      protocol: "tcp" as const,
      family: "IPV4" as const,
      state: "ESTABLISHED" as unknown as "NEW",
    }

    expect(decide(policies, reply)).toBeUndefined()
  })

  test.each(ZONE_NAMES)(
    "blocks CI and %s from each other by name",
    async (name) => {
      const { policies } = await applied()

      for (const suffix of [`block to ${name}`, `block from ${name}`]) {
        expect(
          (policies as unknown as Array<{ name: string; action: string }>).find(
            (policy) => policy.name === `CI network - ${suffix}`,
          )?.action,
        ).toBe("BLOCK")
      }
    },
  )

  test("blocks the storage network by name", async () => {
    const { policies } = await applied()
    const policy = (
      policies as unknown as Array<FirewallPolicyBody & { name: string }>
    ).find((entry) => entry.name === "CI network - block storage")

    expect(policy?.action).toBe("BLOCK")
    expect(policy?.destination?.ips).toEqual(["192.168.20.0/29"])
  })
})
