// Intent (the captain's ask): runner-apply finishes, a second run changes
// nothing, and SSH to the Mac answers when the router lists its own rules for
// the Runners zone and for the SSH allows. Only the listed computers reach the
// Mac, and it reaches nothing at home.
import type { FirewallPolicy } from "@ha/unifi-client"
import { listFirewallPolicies } from "@ha/unifi-client"

import type { Options } from "../../ci/test-support/controller"
import { fakeController } from "../../ci/test-support/controller"
import type { Connection } from "../../test-support/decide"
import { decidedBy } from "../../test-support/decide"
import type { ReturnRules } from "../../test-support/routerRules"
import { run } from "../run"

const PREFIX = "Runner network - "
const CLUSTER = "10.9.0.10"
const FIRSTMATE = "10.9.0.11"
const MACBOOK = "10.9.0.20"
const LISTED = [CLUSTER, FIRSTMATE, MACBOOK]
const OTHER = "10.9.0.99"
const MAC = "192.168.40.101"
const GATEWAY = "192.168.40.1"

type Controller = ReturnType<typeof fakeController>

const go = async (
  controller: Controller,
  mode: "plan" | "apply" | "verify",
  env: NodeJS.ProcessEnv = {},
) => {
  const lines: string[] = []
  const ok = await run(mode, {
    session: controller.session,
    ports: [],
    sources: [
      { label: "the cluster node", ips: [CLUSTER] },
      { label: "firstmate", ips: [FIRSTMATE] },
      { label: "the captain's computers", ips: [MACBOOK] },
    ],
    env: { RUNNER_VERIFY: "controller", ...env },
    out: (line) => lines.push(line),
    reach: [],
  })
  return { ok, lines, text: lines.join("\n") }
}

const APPLY = { UNIFI_RUNNER: "apply" }
const REMOVE = { UNIFI_RUNNER: "remove" }

const MARKS: ReturnRules[] = ["marked", "unmarked"]

describe.each(MARKS)(
  "beside the router's own rules, its return rules %s as its own",
  (returnRules) => {
    test("apply finishes with the HTTPS allow on, and a second run writes nothing", async () => {
      const controller = fakeController({ returnRules })

      const first = await go(controller, "apply", APPLY)
      const writes = controller.state.writes.length
      const second = await go(controller, "apply", APPLY)

      expect(first.ok).toBe(true)
      expect(first.text).toContain("Done.")
      expect(
        controller.state.policies.find((p) => p.name.includes("https to"))
          ?.enabled,
      ).toBe(true)
      expect(second.ok).toBe(true)
      expect(second.text).toContain("nothing to change")
      expect(controller.state.writes).toHaveLength(writes)
    })

    test("verify finds nothing wrong with the firewall", async () => {
      const controller = fakeController({ returnRules })
      await go(controller, "apply", APPLY)

      const { lines } = await go(controller, "verify")

      expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual([
        "FAIL - the Mac's port is listed in runner ports.json",
        "FAIL - the runner network was tested from the Mac",
      ])
    })

    test("rollback deletes what apply made and asks for none of the router's rules", async () => {
      const controller = fakeController({ returnRules })
      const before = structuredClone(controller.state)
      await go(controller, "apply", APPLY)
      const made = new Set(controller.state.policies.map((p) => p._id))

      const { ok, text } = await go(controller, "apply", REMOVE)

      expect(ok).toBe(true)
      expect(text).not.toContain("KEPT")
      expect(controller.state.policies).toEqual(before.policies)
      expect(controller.state.zones).toEqual(before.zones)
      expect(controller.state.networks).toEqual(before.networks)
      const deleted = controller.state.writes
        .filter((write) => write.method === "DELETE")
        .filter((write) => write.path.includes("/firewall-policies/"))
        .map((write) => write.path.split("/").pop())
      expect(deleted.every((id) => made.has(id))).toBe(true)
    })
  },
)

test("an SSH allow turned into a reply-only rule is still ours, and is repaired in place", async () => {
  const controller = fakeController()
  await go(controller, "apply", APPLY)
  const count = controller.state.policies.length
  const allow = controller.state.policies.find((p) =>
    p.name.includes("ssh from firstmate"),
  )
  Object.assign(allow ?? {}, { connection_state_type: "RESPOND_ONLY" })

  const { ok } = await go(controller, "apply", APPLY)

  expect(ok).toBe(true)
  expect(allow?.connection_state_type).toBe("ALL")
  expect(controller.state.policies).toHaveLength(count)
})

test("an allow that only borrows a return rule's name stops apply before any policy is written", async () => {
  const controller = fakeController()
  await go(controller, "apply", APPLY)
  const { state } = controller
  const runners = state.zones.find((zone) => zone.name === "Runners")?._id
  state.policies.push({
    ...structuredClone(
      state.policies.find((p) => p.name.includes("ssh from firstmate")),
    ),
    _id: "p-foreign",
    name: `${PREFIX}ssh from firstmate (Return)`,
    source: { zone_id: "z-vpn", matching_target: "ANY" },
    destination: { zone_id: runners, matching_target: "ANY" },
  })
  const writes = state.writes.length

  const { ok, text } = await go(controller, "apply", APPLY)

  expect(ok).toBe(false)
  expect(text).toContain(
    "listed once (found Runner network - ssh from firstmate (Return))",
  )
  expect(text).toContain("REFUSED: a check failed, so nothing was changed.")
  expect(state.writes).toHaveLength(writes)
})

describe("the preflight on a router with no rule that has a destination address or port", () => {
  const bare = (options: Options = {}) => {
    const controller = fakeController(options)
    controller.state.policies = []
    return controller
  }

  test("passes, and apply finishes", async () => {
    const controller = bare()

    const plan = await go(controller, "plan")
    const apply = await go(controller, "apply", APPLY)

    expect(plan.lines.filter((line) => line.includes("FAIL"))).toEqual([])
    expect(plan.ok).toBe(true)
    expect(apply.ok).toBe(true)
  })

  test.each(["ips", "port", "port_matching_type"])(
    "apply stops with the HTTPS allow off when the router then drops destination.%s",
    async (field) => {
      const controller = bare({
        store: ({ destination, ...policy }) => ({
          ...policy,
          destination: { ...destination, [field]: undefined },
        }),
      })

      const { ok, text } = await go(controller, "apply", APPLY)

      expect(ok).toBe(false)
      expect(text).toContain("did not read back as written.")
      expect(
        controller.state.policies.find((p) => p.name.includes("https to"))
          ?.enabled,
      ).toBe(false)
    },
  )
})

/** Zones a router may or may not list beside Internal, External and Gateway. */
const OPTIONAL = [
  { _id: "z-vpn", name: "Vpn", zone_key: "vpn", network_ids: [] },
  { _id: "z-hot", name: "Hotspot", zone_key: "hotspot", network_ids: [] },
  { _id: "z-dmz", name: "Dmz", zone_key: "dmz", network_ids: [] },
  { _id: "z-cam", name: "Cameras", network_ids: [] },
]
const ALWAYS = ["z-int", "z-ext", "z-gw"]
const PORTS = [22, 53, 443, 6443, 8123]
const ADDRESSES = [...LISTED, OTHER, GATEWAY, "203.0.113.7", "8.8.8.8"]

const KINDS = (["tcp", "udp", "icmp"] as const).flatMap((protocol) =>
  (["IPV4", "IPV6"] as const).flatMap((family) =>
    (["NEW", "INVALID"] as const).map((state) => ({ protocol, family, state })),
  ),
)

/** Every new connection between the Mac and another zone, over these addresses and ports. */
const connections = (others: string[], runners: string): Connection[] =>
  others.flatMap((other) =>
    KINDS.flatMap((kind) =>
      PORTS.flatMap((port) =>
        ADDRESSES.flatMap((ip) => [
          {
            ...kind,
            from: { zone: other, ip },
            to: { zone: runners, ip: MAC, port },
          },
          {
            ...kind,
            from: { zone: runners, ip: MAC },
            to: { zone: other, ip, port },
          },
        ]),
      ),
    ),
  )

/**
 * What the captain asked may open: SSH from a listed computer, and DNS to the
 * runner gateway. The HTTPS allow matches by name, and no address here has one.
 */
const mayOpen = ({ from, to, protocol, family }: Connection): boolean =>
  family === "IPV4" &&
  ((from.zone === "z-int" &&
    LISTED.includes(from.ip) &&
    protocol === "tcp" &&
    to.port === 22) ||
    (to.zone === "z-gw" &&
      to.ip === GATEWAY &&
      protocol !== "icmp" &&
      to.port === 53))

/** Replies to SSH, to HTTPS and to DNS, on their way back. */
const replies = (runners: string): Connection[] => {
  const reply = {
    protocol: "tcp",
    family: "IPV4",
    state: "ESTABLISHED",
  } as const
  const mac = { zone: runners, ip: MAC }
  return [
    ...LISTED.map((ip) => ({
      ...reply,
      from: mac,
      to: { zone: "z-int", ip, port: 50000 },
    })),
    {
      ...reply,
      from: { zone: "z-ext", ip: "203.0.113.7" },
      to: { ...mac, port: 50000 },
    },
    {
      ...reply,
      protocol: "udp",
      from: { zone: "z-gw", ip: GATEWAY },
      to: { ...mac, port: 50000 },
    },
  ]
}

const evaluated = async (controller: Controller): Promise<FirewallPolicy[]> =>
  (await listFirewallPolicies(controller.session)).sort(
    (a, b) => (a.index ?? 0) - (b.index ?? 0),
  )

test("only SSH from a listed computer and DNS open a connection, and their replies pass, whatever zones the router lists", async () => {
  let cases = 0
  const wrong: string[] = []
  for (let subset = 0; subset < 2 ** OPTIONAL.length; subset++) {
    for (const returnRules of MARKS) {
      const controller = fakeController({ returnRules })
      const { state } = controller
      state.zones = [
        ...state.zones.filter((zone) => ALWAYS.includes(zone._id)),
        ...structuredClone(OPTIONAL.filter((_, at) => subset & (1 << at))),
      ]
      const others = state.zones.map((zone) => zone._id)

      const { ok } = await go(controller, "apply", APPLY)

      cases += 1
      const label = `zones ${subset}, ${returnRules}`
      if (!ok) {
        wrong.push(`${label}: apply failed`)
      }
      const runners = state.zones.find((zone) => zone.name === "Runners")?._id
      const policies = await evaluated(controller)
      for (const connection of connections(others, runners)) {
        const by = decidedBy(policies, connection)
        // One of ours, so that nothing rests on the router's default.
        if (
          !by?.name.startsWith(PREFIX) ||
          by.action !== (mayOpen(connection) ? "ALLOW" : "BLOCK")
        ) {
          wrong.push(`${label}: ${JSON.stringify(connection)} by ${by?.name}`)
        }
      }
      for (const reply of replies(runners)) {
        const by = decidedBy(policies, reply)
        if (by?.action !== "ALLOW") {
          wrong.push(`${label}: reply ${JSON.stringify(reply)} by ${by?.name}`)
        }
      }
    }
  }

  expect(cases).toBe(32)
  expect(wrong.slice(0, 5)).toEqual([])
})
