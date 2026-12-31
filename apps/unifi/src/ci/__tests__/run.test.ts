// Intent (the captain's ask): unifi:ci-probe, ci-plan, ci-apply and ci-verify
// build a CI network on its own VLAN, IPv6 off; write allows disabled, read
// everything back, then enable; use VLAN 50 only if it is free; check that the
// new node's switch port passes the tagged VLAN.
import type { Options, Row, State } from "../test-support/controller"
import {
  NODE,
  NODE_PORT,
  fakeController,
  fakeReach,
} from "../test-support/controller"
import { SWITCH } from "../../storage/test-support/fixtures"
import type { NodeRef } from "../config"
import { parseCiSources, parseNodePort } from "../config"
import { run } from "../run"

const PREFIX = "CI network - "
const ALLOWS = [
  "ssh from the MacBook Pro",
  "kubernetes api from the MacBook Pro",
  "metrics from k8s-main",
  "internet",
].map((name) => `${PREFIX}${name}`)
const BLOCKS = [
  "block private addresses",
  "block storage",
  ...["Internal", "External", "Gateway", "Vpn", "Dmz"].flatMap((zone) => [
    `block to ${zone}`,
    `block from ${zone}`,
  ]),
].map((name) => `${PREFIX}${name}`)

const sources = parseCiSources({
  macbookIps: "10.9.0.20",
  k8sIp: "10.9.0.10",
})

type Controller = ReturnType<typeof fakeController>

const go = async (
  controller: Controller,
  mode: Parameters<typeof run>[0],
  env: NodeJS.ProcessEnv = {},
  node: NodeRef = NODE,
  reach = fakeReach(),
) => {
  const lines: string[] = []
  const ok = await run(mode, {
    session: controller.session,
    sources,
    node,
    env,
    out: (line) => lines.push(line),
    reach,
  })
  return { ok, text: lines.join("\n") }
}

const APPLY = { UNIFI_CI: "apply" }
const REMOVE = { UNIFI_CI: "remove" }
const apply = (controller: Controller) => go(controller, "apply", APPLY)
const ours = (state: State): Row[] =>
  state.policies.filter((policy) => policy.name.startsWith(PREFIX))
const policy = (state: State, suffix: string): Row =>
  ours(state).find((entry) => entry.name === `${PREFIX}${suffix}`) as Row
const enabledAllows = (state: State): string[] =>
  ours(state)
    .filter((p) => p.action === "ALLOW" && p.enabled !== false)
    .map((p) => p.name)

/**
 * After each write that is not a delete, an enabled allow needs every named
 * block stored and on. The read-back tests cover addresses and ports.
 */
const watch = () => {
  const violations: string[] = []
  const afterWrite: Options["afterWrite"] = (state, write) => {
    const open = enabledAllows(state)
    if (open.length === 0 || write.method === "DELETE") {
      return
    }
    const missing = BLOCKS.filter(
      (name) => state.policies.find((p) => p.name === name)?.enabled !== true,
    )
    if (missing.length > 0) {
      violations.push(`${open.join(", ")} on without ${missing.join(", ")}`)
    }
  }
  return { violations, afterWrite }
}

/**
 * What the first live apply left when the router refused its first policy: the
 * network switched off, its zone holding it and no policy, on a router that
 * also has a Hotspot zone.
 */
const leftByTheRefusedApply = (options: Options = {}) => {
  const controller = fakeController(options)
  controller.state.zones.push({
    _id: "z-hot",
    name: "Hotspot",
    zone_key: "hotspot",
    network_ids: [],
  })
  controller.state.networks.push({
    _id: "net-ci",
    name: "CI",
    purpose: "corporate",
    enabled: false,
    vlan_enabled: true,
    vlan: 50,
    networkgroup: "LAN",
    ip_subnet: "192.168.50.1/24",
    dhcpd_enabled: false,
    ipv6_interface_type: "none",
  })
  controller.state.zones.push({
    _id: "z-ci",
    name: "CI",
    network_ids: ["net-ci"],
  })
  return controller
}

describe("from what the refused apply left", () => {
  test("plan lists the 18 policies and writes nothing", async () => {
    const controller = leftByTheRefusedApply()

    const { ok, text } = await go(controller, "plan")

    expect(ok).toBe(true)
    expect(text).toContain("18 firewall policies to write")
    expect(controller.state.writes).toEqual([])
  })

  test("apply writes every policy and verify passes", async () => {
    const controller = leftByTheRefusedApply()

    const applied = await apply(controller)
    const verified = await go(controller, "verify")

    expect(applied.text).not.toContain("STOP")
    expect(applied.ok).toBe(true)
    expect(ours(controller.state)).toHaveLength(18)
    expect(verified.ok).toBe(true)
  })

  test("a failure once the network is on switches it off and says how to look", async () => {
    // Writes 1 to 20: network off, the 18 policies, network on. Write 21
    // enables the first allow.
    const controller = leftByTheRefusedApply({ failWrite: 21 })

    const { text } = await apply(controller)

    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(false)
    expect(enabledAllows(controller.state)).toEqual([])
    expect(text).toContain("Run yarn nx run unifi:ci-plan to see")
  })
})

describe("apply", () => {
  test("builds the network, its zone and the policies, with every allow enabled", async () => {
    const controller = fakeController()

    const { ok } = await apply(controller)

    expect(ok).toBe(true)
    const network = controller.state.networks.find((n) => n.name === "CI")
    expect(network).toMatchObject({
      vlan: 50,
      ip_subnet: "192.168.50.1/24",
      dhcpd_enabled: false,
      ipv6_interface_type: "none",
    })
    expect(
      controller.state.zones.find((z) => z.name === "CI")?.network_ids,
    ).toEqual([network?._id])
    expect(enabledAllows(controller.state).sort()).toEqual([...ALLOWS].sort())
    expect(
      policy(controller.state, "metrics from k8s-main").destination.port,
    ).toBe("9100,30080")
    expect(
      policy(controller.state, "ssh from the MacBook Pro").source.ips,
    ).toEqual(["10.9.0.20"])
  })

  test("never touches a switch port", async () => {
    const controller = fakeController()

    await apply(controller)

    expect(
      controller.state.writes.filter((w) => w.path.includes("/rest/device")),
    ).toEqual([])
  })

  test("writes nothing the second time", async () => {
    const controller = fakeController()
    await apply(controller)
    const writes = controller.state.writes.length

    const { ok, text } = await apply(controller)

    expect(ok).toBe(true)
    expect(text).toContain("nothing to change")
    expect(controller.state.writes).toHaveLength(writes)
  })

  test("is held without UNIFI_CI=apply", async () => {
    const controller = fakeController()

    const { text } = await go(controller, "apply")

    expect(text).toContain("HELD")
    expect(controller.state.writes).toEqual([])
  })

  test("creates every allow disabled and enables none before the last block is written", async () => {
    const controller = fakeController()

    await apply(controller)

    const policies = controller.state.writes.filter((w) =>
      w.path.includes("firewall-policies"),
    )
    const created = policies.filter((w) => w.method === "POST")
    expect(
      created.filter((w) => w.body?.action === "ALLOW" && w.body.enabled),
    ).toEqual([])
    const lastCreate = policies.lastIndexOf(
      created[created.length - 1] as never,
    )
    const firstEnable = policies.findIndex(
      (w) => w.body?.action === "ALLOW" && w.body.enabled === true,
    )
    expect(firstEnable).toBeGreaterThan(lastCreate)
  })

  test("no failed write leaves an allow on without every block", async () => {
    const whole = fakeController()
    await apply(whole)
    const total = whole.state.writes.length

    for (let at = 1; at <= total; at++) {
      const { violations, afterWrite } = watch()
      const controller = fakeController({ failWrite: at, afterWrite })

      const outcome = await apply(controller).catch(() => ({ ok: false }))

      expect({ at, ok: outcome.ok }).toEqual({ at, ok: false })
      expect({ at, violations }).toEqual({ at, violations: [] })
      expect({ at, open: enabledAllows(controller.state) }).toEqual({
        at,
        open: [],
      })
    }
  })

  test("no failed read leaves the run passing", async () => {
    const whole = fakeController()
    await apply(whole)
    const total = whole.state.writes.length

    for (let at = 3; at <= total; at++) {
      const { violations, afterWrite } = watch()
      const controller = fakeController({ failReadAfter: at, afterWrite })

      const outcome = await apply(controller).catch(() => ({ ok: false }))

      expect({ at, ok: outcome.ok }).toEqual({ at, ok: false })
      expect({ at, violations }).toEqual({ at, violations: [] })
      expect({ at, open: enabledAllows(controller.state) }).toEqual({
        at,
        open: [],
      })
    }
  })

  test("switches the allows off after any one failed policy read", async () => {
    let total = 0
    await apply(
      fakeController({
        beforeRead: (_state, path) => {
          total += path.endsWith("/firewall-policies") ? 1 : 0
        },
      }),
    )

    // The first two are the reads the plan and apply start from.
    for (let at = 3; at <= total; at++) {
      const controller = fakeController({ failRead: at })

      const outcome = await apply(controller).catch(() => ({ ok: false }))

      // One lost read is either got over, and the run finishes confirmed, or
      // it stops with every allow off.
      expect({ at, open: enabledAllows(controller.state).length }).toEqual({
        at,
        open: outcome.ok ? ALLOWS.length : 0,
      })
    }
  })

  test.each<[string, NonNullable<Options["store"]>]>([
    [
      "drops the source addresses of an allow",
      (p) =>
        p.source?.ips
          ? { ...p, source: { ...p.source, ips: [], matching_target: "ANY" } }
          : p,
    ],
    [
      "keeps only the first metric port",
      (p) =>
        p.destination?.port === "9100,30080"
          ? { ...p, destination: { ...p.destination, port: "9100" } }
          : p,
    ],
    [
      "drops the address list of a block",
      (p) =>
        p.name === `${PREFIX}block private addresses`
          ? { ...p, destination: { ...p.destination, ips: [] } }
          : p,
    ],
  ])("enables nothing when the controller %s", async (_what, store) => {
    const controller = fakeController({ store })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("STOP")
    expect(
      controller.state.writes.filter(
        (w) =>
          w.method === "PUT" &&
          w.body?.action === "ALLOW" &&
          w.body.enabled === true,
      ),
    ).toEqual([])
  })

  test("switches off the allows a controller created enabled", async () => {
    const created = new Set<string>()
    const controller = fakeController({
      store: (p) => {
        if (p.action !== "ALLOW" || created.has(p._id)) {
          return p
        }
        created.add(p._id)
        return { ...p, enabled: true }
      },
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("was not stored switched off")
    expect(enabledAllows(controller.state)).toEqual([])
    expect(ours(controller.state).filter((p) => p.action === "BLOCK")).toEqual(
      [],
    )
    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(false)
  })

  test("writes no policy while a controller keeps the new network on", async () => {
    const controller = fakeController({
      afterWrite: (state) => {
        const network = state.networks.find((n) => n.name === "CI")
        if (network) {
          network.enabled = true
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(ours(controller.state)).toEqual([])
  })

  test("switches a live network off before it writes a missing block", async () => {
    const controller = fakeController()
    await apply(controller)
    controller.state.policies = controller.state.policies.filter(
      (p) => p.name !== `${PREFIX}block to Vpn`,
    )
    const writes = controller.state.writes.length

    const { ok } = await apply(controller)

    expect(ok).toBe(true)
    expect(controller.state.writes[writes]).toMatchObject({
      body: { enabled: false },
    })
    expect(controller.state.writes[writes]?.path).toContain("/rest/networkconf")
  })

  test("leaves the network off when a zone appears while it writes", async () => {
    let added = false
    const controller = fakeController({
      afterWrite: (state) => {
        if (!added && ours(state).length > 0) {
          added = true
          state.zones.push({ _id: "z-cam", name: "Cameras", network_ids: [] })
        }
      },
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("zones changed")
    expect(enabledAllows(controller.state)).toEqual([])
    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(false)
  })

  test("switches the network back off when a zone appears once it is on", async () => {
    let added = false
    const controller = fakeController({
      afterWrite: (state) => {
        if (
          !added &&
          state.networks.some((n) => n.name === "CI" && n.enabled === true)
        ) {
          added = true
          state.zones.push({ _id: "z-cam", name: "Cameras", network_ids: [] })
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(false)
  })

  test("stops when the network comes back on while the rules are written", async () => {
    let switched = false
    const controller = fakeController({
      afterWrite: (state) => {
        const network = state.networks.find((n) => n.name === "CI")
        if (!switched && network && ours(state).length > 0) {
          switched = true
          network.enabled = true
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(enabledAllows(controller.state)).toEqual([])
  })

  test("switches the network on only after every rule is stored, and before any allow", async () => {
    const controller = fakeController()

    await apply(controller)

    const writes = controller.state.writes
    const networkOn = writes.findIndex(
      (w) => w.path.includes("/rest/networkconf") && w.body?.enabled === true,
    )
    const lastCreate = writes.reduce(
      (last, w, at) =>
        w.method === "POST" && w.path.includes("firewall-policies") ? at : last,
      -1,
    )
    const firstAllowOn = writes.findIndex(
      (w) => w.body?.action === "ALLOW" && w.body.enabled === true,
    )
    expect(writes[0]?.body).toMatchObject({ name: "CI", enabled: false })
    expect(networkOn).toBeGreaterThan(lastCreate)
    expect(firstAllowOn).toBeGreaterThan(networkOn)
  })

  test.each<[string, (state: State) => void]>([
    [
      "the network stored with DHCP on",
      (state) => {
        const network = state.networks.find((n) => n.name === "CI")
        Object.assign(network as Row, { dhcpd_enabled: true })
      },
    ],
    [
      "a second network in the zone",
      (state) => {
        state.zones.find((z) => z.name === "CI")?.network_ids.push("net-iot")
      },
    ],
  ])("enables nothing with %s", async (_what, change) => {
    const controller = fakeController({
      afterWrite: (state, write) => {
        if (write.method === "POST" && write.path.endsWith("/firewall/zone")) {
          change(state)
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(enabledAllows(controller.state)).toEqual([])
    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(false)
  })

  test("finishes on a second run after a failed first one", async () => {
    const options: Options = { failWrite: 5 }
    const controller = fakeController(options)
    await apply(controller)
    delete options.failWrite

    const { ok } = await apply(controller)

    expect(ok).toBe(true)
    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(true)
    expect(enabledAllows(controller.state)).toHaveLength(ALLOWS.length)
  })

  test("writes nothing when the VLAN is taken between the plan and the apply", async () => {
    let reads = 0
    const controller = fakeController({
      beforeRead: (state, path) => {
        if (path.endsWith("/rest/networkconf") && ++reads === 2) {
          state.networks.push({
            _id: "net-cam",
            name: "Cameras",
            purpose: "vlan-only",
            vlan: 50,
          })
        }
      },
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("changed since the plan")
    expect(controller.state.writes).toEqual([])
  })

  test("does not take an allow with no enabled field for switched off", async () => {
    const controller = fakeController({
      store: (p) => {
        const { enabled, ...rest } = p
        return p.action === "ALLOW" ? rest : p
      },
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("THESE MAY STILL BE ENABLED")
    expect(
      controller.state.writes.filter(
        (w) => w.body?.action === "ALLOW" && w.body.enabled === true,
      ),
    ).toEqual([])
  })

  test("enables nothing when a staged allow loses its enabled field", async () => {
    let done = false
    const controller = fakeController({
      beforeRead: (state, path) => {
        const stored = ours(state)
        if (
          !done &&
          path.endsWith("/firewall-policies") &&
          stored.length === ALLOWS.length + BLOCKS.length
        ) {
          done = true
          delete policy(state, "internet").enabled
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(
      controller.state.writes.filter(
        (w) => w.body?.action === "ALLOW" && w.body.enabled === true,
      ),
    ).toEqual([])
  })

  test("switches the allows off again when an enabled one does not read back", async () => {
    const controller = fakeController({
      store: (p) =>
        p.name === `${PREFIX}metrics from k8s-main` && p.enabled === true
          ? { ...p, source: { ...p.source, ips: [], matching_target: "ANY" } }
          : p,
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("Every allow this setup owns reads back disabled.")
    expect(enabledAllows(controller.state)).toEqual([])
  })

  test("says which allows may still be on when they cannot be switched off", async () => {
    const controller = fakeController({
      store: (p) => (p.action === "ALLOW" ? { ...p, enabled: true } : p),
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    // The warning's own words: the plan and the stop reason name policies too.
    expect(text.split("THESE MAY STILL BE ENABLED")[1]).toContain(
      `${PREFIX}ssh from the MacBook Pro`,
    )
  })

  test("enables nothing while another policy allows traffic out of CI", async () => {
    const controller = fakeController({
      afterWrite: (state, write) => {
        const zone = state.zones.find((z) => z.name === "CI")
        if (zone && write.path.endsWith("/firewall/zone")) {
          state.policies.push({
            _id: "p-mine",
            name: "Let CI reach the NAS",
            enabled: true,
            action: "ALLOW",
            source: { zone_id: zone._id },
            destination: { zone_id: "z-int" },
          })
        }
      },
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("Let CI reach the NAS")
    expect(enabledAllows(controller.state)).toEqual([])
  })

  test("refuses when VLAN 50 is taken, and writes nothing", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "net-cam",
      name: "Cameras",
      purpose: "vlan-only",
      vlan: "50",
    })

    const { ok, text } = await apply(controller)

    expect(ok).toBe(false)
    expect(text).toContain("used by Cameras")
    expect(controller.state.writes).toEqual([])
  })

  test("refuses when a wider network already covers the subnet", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "net-wide",
      name: "Lab",
      purpose: "corporate",
      vlan: 60,
      ip_subnet: "192.168.48.1/20",
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(controller.state.writes).toEqual([])
  })

  test("adds a block for a new zone only while nothing is on the CI network", async () => {
    const controller = fakeController()
    await apply(controller)
    controller.state.zones.push({
      _id: "z-cam",
      name: "Cameras",
      network_ids: [],
    })
    controller.state.clients.push({ mac: "02:00:00:00:00:50", network: "CI" })
    const writes = controller.state.writes.length

    const attached = await apply(controller)

    expect(attached.ok).toBe(false)
    expect(attached.text).toContain("Shut the CI VM down")
    expect(controller.state.writes).toHaveLength(writes)

    controller.state.clients.pop()
    const { ok } = await apply(controller)

    expect(ok).toBe(true)
    expect(policy(controller.state, "block to Cameras").enabled).toBe(true)
    expect(policy(controller.state, "block from Cameras").enabled).toBe(true)
  })

  // The run reads the zones to plan, again before writing, and again before
  // the policies.
  test.each([
    ["before the first write", 2],
    ["before the policies", 3],
  ])(
    "refuses a block that only appears %s, with the CI VM on the network",
    async (_when, at) => {
      let reads = 0
      let arrive = false
      const controller = fakeController({
        beforeRead: (state, path) => {
          if (arrive && path.endsWith("/firewall/zone") && ++reads === at) {
            state.zones.push({
              _id: "z-cam",
              name: "Cameras",
              network_ids: [],
            })
          }
        },
      })
      await apply(controller)
      policy(controller.state, "metrics from k8s-main").destination.port =
        "9100"
      controller.state.clients.push({ mac: "02:00:00:00:00:50", network: "CI" })
      const writes = controller.state.writes.length
      arrive = true

      const { ok, text } = await apply(controller)

      expect(ok).toBe(false)
      expect(text).toContain("Shut the CI VM down")
      expect(controller.state.writes).toHaveLength(writes)
    },
  )

  test("leaves a drifted network alone while the CI VM is on it", async () => {
    const controller = fakeController()
    await apply(controller)
    const network = controller.state.networks.find((n) => n.name === "CI")
    Object.assign(network as Row, { dhcpd_enabled: true })
    controller.state.clients.push({ mac: "02:00:00:00:00:50", network: "CI" })
    const writes = controller.state.writes.length

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(controller.state.writes).toHaveLength(writes)
  })

  test("repairs an allow while the CI VM is on the network", async () => {
    const controller = fakeController()
    await apply(controller)
    policy(controller.state, "metrics from k8s-main").destination.port = "9100"
    controller.state.clients.push({
      mac: "02:00:00:00:00:50",
      ip: "192.168.50.10",
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(true)
    expect(
      policy(controller.state, "metrics from k8s-main").destination.port,
    ).toBe("9100,30080")
    expect(enabledAllows(controller.state)).toHaveLength(ALLOWS.length)
  })

  test("writes no block on the live network when one changes during an allow repair", async () => {
    let arrive = false
    const controller = fakeController({
      beforeRead: (state, path) => {
        if (
          arrive &&
          path.endsWith("/firewall-policies") &&
          enabledAllows(state).length === 0
        ) {
          arrive = false
          policy(state, "block to Vpn").enabled = false
        }
      },
    })
    await apply(controller)
    policy(controller.state, "metrics from k8s-main").destination.port = "9100"
    controller.state.clients.push({ mac: "02:00:00:00:00:50", network: "CI" })
    const writes = controller.state.writes.length
    arrive = true

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(
      controller.state.writes
        .slice(writes)
        .filter((w) => w.body?.action === "BLOCK"),
    ).toEqual([])
  })

  test.each([
    ["under a name of its own", "camera feed"],
    ["under the name of one of ours", "internet"],
  ])("leaves a rule that appears %s as it is", async (_case, suffix) => {
    const foreign = {
      _id: "foreign",
      name: `${PREFIX}${suffix}`,
      action: "ALLOW",
      enabled: true,
      source: { zone_id: "z-int" },
      destination: { zone_id: "z-ext" },
    }
    let added = false
    const controller = fakeController({
      afterWrite: (state, write) => {
        // The switch-off comes after apply's preflight and before it writes a
        // rule; creating the network comes before both.
        if (
          !added &&
          write.method === "PUT" &&
          write.path.includes("/rest/networkconf") &&
          write.body?.enabled === false
        ) {
          added = true
          state.policies.push(structuredClone(foreign) as unknown as Row)
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(controller.state.policies.find((p) => p._id === "foreign")).toEqual(
      foreign,
    )
  })

  // The second argument is the policy read the change first shows in: the one
  // after the allows are switched off, or the one the rules are written from.
  test.each<[string, number, (rule: Row) => void]>([
    [
      "retargeted",
      1,
      (rule) => {
        rule.destination.zone_id = "z-ext"
      },
    ],
    [
      "renamed out of the prefix",
      1,
      (rule) => {
        rule.name = "Camera feed"
      },
    ],
    [
      "renamed just before the rules are written",
      2,
      (rule) => {
        rule.name = "Camera feed"
      },
    ],
  ])(
    "does not write back an allow someone %s when the list is lost",
    async (_case, at, change) => {
      let reads = 0
      let changedAt = 0
      let id: string | undefined
      const options: Options = {}
      const controller = fakeController(options)
      await apply(controller)
      policy(controller.state, "metrics from k8s-main").destination.port =
        "9100"
      const writes = controller.state.writes.length
      options.beforeRead = (state, path) => {
        if (
          state.writes.length === writes ||
          !path.endsWith("/firewall-policies")
        ) {
          return
        }
        reads += 1
        if (reads === at) {
          changedAt = state.writes.length
          const rule = policy(state, "ssh from the MacBook Pro")
          id = rule._id as string
          change(rule)
        }
        // The changed rule was seen, then the list stops answering.
        if (reads >= 3) {
          throw new Error("injected failure reading the policies")
        }
      }

      const { ok } = await apply(controller)

      expect(ok).toBe(false)
      expect(
        controller.state.writes
          .slice(changedAt)
          .filter((w) => w.path.endsWith(`/${id}`)),
      ).toEqual([])
    },
  )

  test("leaves both rows alone when a second copy of an allow appears", async () => {
    let arrive = false
    const controller = fakeController({
      afterWrite: (state, write) => {
        if (
          arrive &&
          write.method === "PUT" &&
          write.path.includes("/rest/networkconf")
        ) {
          arrive = false
          const rule = policy(state, "ssh from the MacBook Pro")
          state.policies.push({ ...structuredClone(rule), _id: "copy" })
        }
      },
    })
    await apply(controller)
    // A missing block, so that apply switches the network off before writing.
    controller.state.policies = controller.state.policies.filter(
      (p) => p.name !== `${PREFIX}block to Vpn`,
    )
    arrive = true

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(
      controller.state.policies
        .filter((p) => p.name === `${PREFIX}ssh from the MacBook Pro`)
        .map((p) => p.enabled),
    ).toEqual([true, true])
  })

  test("applies when the controller lists the same zones in another order", async () => {
    let reordered = false
    const controller = fakeController({
      afterWrite: (state) => {
        if (!reordered && ours(state).length > 0) {
          reordered = true
          state.zones.reverse()
        }
      },
    })

    const { ok } = await apply(controller)

    expect(ok).toBe(true)
    expect(enabledAllows(controller.state)).toHaveLength(ALLOWS.length)
  })

  test("plans on a controller that shows no DHCP pool, port isolation or policy filter", async () => {
    const controller = fakeController()
    for (const stored of controller.state.policies) {
      delete stored.destination.ips
      delete stored.destination.port
      delete stored.destination.port_matching_type
    }
    for (const network of controller.state.networks) {
      delete network.dhcpd_start
      delete network.dhcpd_stop
      delete network.dhcpd_leasetime
    }
    for (const profile of controller.state.profiles) {
      delete profile.isolation
    }

    const { ok } = await go(controller, "plan")

    expect(ok).toBe(true)
  })

  test("leaves a policy under its prefix that it did not make, and stops", async () => {
    const controller = fakeController()
    await apply(controller)
    policy(controller.state, "block to Vpn").action = "ALLOW"
    const writes = controller.state.writes.length

    const { ok } = await apply(controller)

    expect(ok).toBe(false)
    expect(controller.state.writes).toHaveLength(writes)
  })
})

describe("the new node's switch port", () => {
  const onProfile = (controller: Controller, profile: Row) => {
    controller.state.profiles.push({
      _id: "prof-node",
      name: "Node",
      ...profile,
    })
    controller.state.device = {
      ...controller.state.device,
      port_overrides: [{ port_idx: NODE_PORT, portconf_id: "prof-node" }],
    }
  }

  test("passes on a trunk port", async () => {
    const { text } = await go(fakeController(), "probe")

    expect(text).toMatch(/PASS - the new node's switch port .*tagged VLAN 50/)
    expect(text).toContain("VLAN 50 and 192.168.50.1/24 are free")
  })

  test("calls VLAN 50 taken by another network named CI, and configured once it is ours", async () => {
    const theirs = fakeController()
    theirs.state.networks.push({
      _id: "net-other",
      name: "CI",
      purpose: "vlan-only",
      vlan: 50,
    })
    const ours = fakeController()
    await apply(ours)

    const taken = await go(theirs, "probe")
    const configured = await go(ours, "probe")

    expect(taken.text).toContain("is TAKEN by CI")
    expect(configured.text).toContain("already configured")
  })

  test.each<[string, Row]>([
    [
      "blocks every tagged VLAN",
      { forward: "native", tagged_vlan_mgmt: "block_all" },
    ],
    ["is disabled", { forward: "disabled" }],
    ["is access only", { forward: "native" }],
  ])(
    "fails when the port %s, and nothing is written",
    async (_what, profile) => {
      const controller = fakeController()
      onProfile(controller, profile)

      const probe = await go(controller, "probe")
      const plan = await go(controller, "plan")
      const applied = await apply(controller)

      expect(probe.text).toMatch(/FAIL - the new node's switch port/)
      expect([probe.ok, plan.ok, applied.ok]).toEqual([false, false, false])
      expect(controller.state.writes).toEqual([])
    },
  )

  test.each<[string, (controller: Controller) => void]>([
    [
      "the switch is not adopted",
      (controller) => {
        controller.state.device = {
          ...controller.state.device,
          adopted: false,
        }
      },
    ],
    [
      "nothing says what the port carries",
      (controller) => {
        for (const profile of controller.state.profiles) {
          delete profile.forward
          delete profile.tagged_vlan_mgmt
        }
        controller.state.profiles.push({
          _id: "prof-shape",
          name: "Shape",
          forward: "all",
          native_networkconf_id: "net-iot",
          tagged_vlan_mgmt: "auto",
        })
      },
    ],
  ])("applies but does not pass when %s", async (_what, change) => {
    const controller = fakeController()
    change(controller)

    const probe = await go(controller, "probe")
    const applied = await apply(controller)

    expect(probe.ok).toBe(true)
    expect(probe.text).toContain("cannot be told")
    expect(applied.ok).toBe(false)
    expect(applied.text).toContain("then run yarn nx run unifi:ci-verify.")
    expect(enabledAllows(controller.state)).toHaveLength(ALLOWS.length)
  })

  test("holds a port that blocks tagged VLANs though its profile is not listed", async () => {
    const controller = fakeController()
    controller.state.device = {
      ...controller.state.device,
      port_overrides: [
        {
          port_idx: NODE_PORT,
          portconf_id: "prof-gone",
          tagged_vlan_mgmt: "block_all",
        },
      ],
    }

    const applied = await apply(controller)

    expect(applied.ok).toBe(false)
    expect(controller.state.writes).toEqual([])
  })

  test("judges what the switch reports for the port over its profile", async () => {
    const controller = fakeController()
    controller.state.reported = { tagged_vlan_mgmt: "block_all" }

    const { text } = await go(controller, "probe")

    expect(text).toMatch(/FAIL - .*it blocks every tagged VLAN/)
  })

  test("fails when the CI network is excluded from its tagged VLANs", async () => {
    const controller = fakeController()
    await apply(controller)
    const ci = controller.state.networks.find((n) => n.name === "CI")
    onProfile(controller, {
      forward: "customize",
      tagged_vlan_mgmt: "custom",
      excluded_networkconf_ids: [ci?._id],
    })

    const { ok, text } = await go(controller, "verify")

    expect(ok).toBe(false)
    expect(text).toContain('"CI" is excluded from its tagged VLANs')
  })

  test("lets a setting on the port override its profile", async () => {
    const controller = fakeController()
    controller.state.device = {
      ...controller.state.device,
      port_overrides: [{ port_idx: NODE_PORT, tagged_vlan_mgmt: "block_all" }],
    }

    const { text } = await go(controller, "probe")

    expect(text).toMatch(/FAIL - .*it blocks every tagged VLAN/)
  })

  test("is not passed when the controller does not list the node, until the port is named", async () => {
    const controller = fakeController()
    controller.state.clients = []

    const unknown = await go(controller, "probe")
    const named = await go(
      controller,
      "probe",
      {},
      {
        ...NODE,
        port: parseNodePort(`${SWITCH.toUpperCase()}/${NODE_PORT}`),
      },
    )

    expect(unknown.text).toContain("not checked")
    expect(named.text).toMatch(/PASS - the new node's switch port/)
  })
})

describe("verify", () => {
  test("passes after an apply and fails once a block is switched off", async () => {
    const controller = fakeController()
    await apply(controller)

    const before = await go(controller, "verify")
    policy(controller.state, "block to Internal").enabled = false
    const after = await go(controller, "verify")

    expect(before.ok).toBe(true)
    expect(after.ok).toBe(false)
    expect(after.text).toContain(
      'FAIL - policy "CI network - block to Internal" is in place as planned',
    )
  })

  test("fails on an empty controller", async () => {
    const { ok } = await go(fakeController(), "verify")

    expect(ok).toBe(false)
  })
})

describe("remove", () => {
  test("takes out what apply made, allows first", async () => {
    const controller = fakeController()
    await apply(controller)
    const writes = controller.state.writes.length

    const { ok, text } = await go(controller, "apply", REMOVE)

    expect(ok).toBe(true)
    expect(
      [...text.matchAll(/deleted policy "([^"]+)"/g)]
        .slice(0, ALLOWS.length)
        .map((found) => found[1])
        .sort(),
    ).toEqual([...ALLOWS].sort())
    expect(ours(controller.state)).toEqual([])
    expect(controller.state.networks.map((n) => n.name)).not.toContain("CI")
    expect(controller.state.zones.map((z) => z.name)).not.toContain("CI")
    const deleted = controller.state.writes
      .slice(writes)
      .filter((w) => w.path.includes("firewall-policies"))
    expect(deleted).toHaveLength(ALLOWS.length + BLOCKS.length)
  })

  test("keeps everything while someone else's policy refers to the zone", async () => {
    const controller = fakeController()
    await apply(controller)
    const zone = controller.state.zones.find((z) => z.name === "CI")?._id ?? ""
    controller.state.policies.push({
      _id: "theirs",
      name: "VPN may not reach CI",
      action: "BLOCK",
      source: { zone_id: "vpn" },
      destination: { zone_id: zone },
    })
    const writes = controller.state.writes.length

    const { text } = await go(controller, "apply", REMOVE)

    expect(text).toContain("KEPT")
    expect(controller.state.writes).toHaveLength(writes)
  })

  test("switches the network off before it deletes a block", async () => {
    const options: Options = {}
    const controller = fakeController(options)
    await apply(controller)
    const writes = controller.state.writes.length
    // The network off, every policy, then the delete of the network fails.
    options.failWrite = writes + ALLOWS.length + BLOCKS.length + 2

    await go(controller, "apply", REMOVE).catch(() => undefined)

    expect(ours(controller.state)).toEqual([])
    expect(
      controller.state.networks.find((n) => n.name === "CI")?.enabled,
    ).toBe(false)
  })

  test("deletes nothing when the network cannot be switched off", async () => {
    const options: Options = {}
    const controller = fakeController(options)
    await apply(controller)
    options.failWrite = controller.state.writes.length + 1

    const { ok, text } = await go(controller, "apply", REMOVE)

    expect(ok).toBe(false)
    expect(text).toContain("No policy was deleted")
    expect(ours(controller.state)).toHaveLength(ALLOWS.length + BLOCKS.length)
  })

  test("does not call a rollback done while its zone is left behind", async () => {
    const options: Options = {}
    const controller = fakeController(options)
    await apply(controller)
    // The network off, every policy, the network, then the zone.
    options.failWrite =
      controller.state.writes.length + ALLOWS.length + BLOCKS.length + 3

    const first = await go(controller, "apply", REMOVE)
    const again = await go(controller, "apply", REMOVE)
    const reapply = await apply(controller)

    expect(controller.state.zones.map((z) => z.name)).toContain("CI")
    expect([first.ok, again.ok, reapply.ok]).toEqual([false, false, false])
    for (const { text } of [first, again]) {
      expect(text).toContain("INCOMPLETE")
      expect(text).toContain("delete it in the UniFi console")
    }
    expect(reapply.text).toContain("delete it in the UniFi console")
  })

  test("refuses while the CI VM is on the network", async () => {
    const controller = fakeController()
    await apply(controller)
    controller.state.clients.push({ mac: "02:00:00:00:00:50", network: "CI" })
    const writes = controller.state.writes.length

    const { ok } = await go(controller, "apply", REMOVE)

    expect(ok).toBe(false)
    expect(controller.state.writes).toHaveLength(writes)
  })
})

describe("the addresses", () => {
  test("need the MacBook Pro's address", () => {
    expect(() =>
      parseCiSources({ macbookIps: undefined, k8sIp: "10.9.0.10" }),
    ).toThrow("CI_MACBOOK_IPS")
  })

  test("refuse a name, which could resolve to anything", () => {
    expect(() =>
      parseCiSources({ macbookIps: "macbook.lan", k8sIp: "10.9.0.10" }),
    ).toThrow("not an IPv4 address")
  })
})

// Intent (the captain's ask): the router check settles a node the controller
// does not list while it is up: one connection to it, the list read again within
// a limit, and the same failure when it stays away.
describe("a node the controller does not list", () => {
  const quiet = async () => {
    const controller = fakeController()
    await apply(controller)
    const listed = controller.state.clients
    controller.state.clients = []
    return { controller, listed }
  }

  test("is connected to once, found on a later read and passes verify", async () => {
    const { controller, listed } = await quiet()
    const writes = controller.state.writes.length
    const reach = fakeReach((pauses) => {
      if (pauses === 2) {
        controller.state.clients = listed
      }
    })

    const { ok, text } = await go(controller, "verify", {}, NODE, reach)

    expect(ok).toBe(true)
    expect(text).toContain("the controller did not list the node")
    expect(text).toMatch(/PASS - the new node's switch port .*tagged VLAN 50/)
    expect(reach.connected).toEqual([NODE.address])
    expect(reach.pauses).toHaveLength(2)
    expect(controller.state.writes).toHaveLength(writes)
  })

  test("still fails as not checked when it stays unlisted", async () => {
    const { controller } = await quiet()
    const reach = fakeReach()

    const { ok, text } = await go(controller, "verify", {}, NODE, reach)

    expect(ok).toBe(false)
    expect(text).toContain("not checked: the controller lists no wired client")
    expect(reach.connected).toEqual([NODE.address])
    // Six reads, five seconds apart.
    expect(reach.pauses).toEqual(Array(6).fill(5000))
  })

  test("is left alone when its row does not say where it is plugged in", async () => {
    const { controller, listed } = await quiet()
    controller.state.clients = listed.map(
      ({ sw_mac: _mac, sw_port: _port, ...row }) => row,
    )
    const reach = fakeReach()

    const { ok, text } = await go(controller, "verify", {}, NODE, reach)

    expect(ok).toBe(false)
    expect(text).toContain("(not checked: the controller lists no wired client")
    expect(text).not.toContain("did not list the node")
    expect(reach.connected).toEqual([])
  })

  test.each<[string, () => Promise<Controller>, NodeRef]>([
    [
      "listed",
      async () => {
        const controller = fakeController()
        await apply(controller)
        return controller
      },
      NODE,
    ],
    [
      "given its port by CI_NODE_PORT",
      async () => (await quiet()).controller,
      { ...NODE, port: parseNodePort(`${SWITCH}/${NODE_PORT}`) },
    ],
  ])("is not connected to when it is %s", async (_what, setUp, node) => {
    const reach = fakeReach()

    const { ok } = await go(await setUp(), "verify", {}, node, reach)

    expect(ok).toBe(true)
    expect(reach.connected).toEqual([])
  })
})
