import type { UnifiSession } from "@ha/unifi-client"

import {
  SWITCH,
  allProfile,
  defaultNetwork,
  switchConfig,
  switchState,
} from "../../storage/test-support/fixtures"
import { refuseAsRouter } from "../../test-support/refusal"
import type { ReturnRules } from "../../test-support/routerRules"
import { routerRules } from "../../test-support/routerRules"
import type { SshSource } from "../config"
import type { Remote } from "../reach"
import { isOurPolicy } from "../plan"
import { classifyDns, reachTargets } from "../reach"
import { StopError, applyPortSteps } from "../apply"
import { run } from "../run"

const LEGACY = "/proxy/network/api/s/default"
const V2 = "/proxy/network/v2/api/site/default"
const PREFIX = "Runner network - "
const MAC_ADDRESS = "192.168.40.101"

const sources: SshSource[] = [
  { label: "the cluster node", ips: ["10.9.0.10"] },
  { label: "firstmate", ips: ["10.9.0.11"] },
  { label: "the captain's computers", ips: ["10.9.0.20", "10.9.0.21"] },
]

type Row = Record<string, any>

/** Every policy a finished apply leaves, which is also what the isolation needs. */
const NAMES = [
  "ssh from the cluster node",
  "ssh from firstmate",
  "ssh from the captain's computers",
  "dns to the gateway",
  "block private addresses",
  "https to GitHub and package sources",
  "block to Internal",
  "block to External",
  "block to Gateway",
  "block to Vpn",
  "block from Internal",
  "block from External",
  "block from Gateway",
  "block from Vpn",
].map((name) => `${PREFIX}${name}`)
const DENIES = NAMES.filter(
  (name) =>
    !name.includes("ssh") && !name.includes("dns") && !name.includes("https"),
)

/** A policy the way the controller shows its own, with every field apply writes. */
const builtIn: Row = {
  _id: "p-0",
  name: "Allow Return Traffic",
  enabled: true,
  action: "ALLOW",
  protocol: "all",
  ip_version: "BOTH",
  connection_state_type: "RESPOND_ONLY",
  create_allow_respond: false,
  connection_states: [],
  match_opposite_protocol: false,
  match_ip_sec: false,
  icmp_typename: "ANY",
  icmp_v6_typename: "ANY",
  logging: false,
  schedule: { mode: "ALWAYS" },
  index: 10000,
  predefined: true,
  source: { zone_id: "z-int", matching_target: "ANY" },
  destination: {
    zone_id: "z-ext",
    matching_target: "IP",
    ips: ["203.0.113.0/24"],
    port: "443",
    port_matching_type: "SPECIFIC",
  },
}

const iotNetwork: Row = {
  _id: "net-iot",
  name: "IoT",
  purpose: "corporate",
  enabled: true,
  vlan_enabled: true,
  vlan: 30,
  ip_subnet: "192.168.30.1/24",
  dhcpd_enabled: true,
  dhcpd_start: "192.168.30.100",
  dhcpd_stop: "192.168.30.199",
  dhcpd_leasetime: 86400,
  ipv6_interface_type: "none",
}

/**
 * An in-memory controller with the legacy endpoints and the v2 firewall ones.
 * It refuses the policy writes the router refuses, and lists the router's own
 * rules beside the stored ones, which `state.policies` holds.
 * `dropDomains` makes it ignore the domain list, as a version without name
 * matching would. `failWrite` makes the Nth write fail, and `failListAfter`
 * makes policy reads fail after the Nth write. Every write is followed by a
 * check that the HTTPS allow is never on while a deny is missing and that the
 * Mac's port is never attached before the isolation is complete.
 */
const fakeController = (
  options: {
    version?: string
    dropDomains?: boolean
    bareFirewall?: boolean
    failWrite?: number
    failListAfter?: number
    uplink?: boolean
    returnRules?: ReturnRules
    onZoneCreated?: (state: Row) => void
  } = {},
) => {
  const state = {
    networks: [
      { ...structuredClone(defaultNetwork), networkgroup: "LAN" },
      structuredClone(iotNetwork),
    ] as Row[],
    profiles: [
      {
        ...structuredClone(allProfile),
        forward: "all",
        native_networkconf_id: "net-default",
        tagged_vlan_mgmt: "auto",
        isolation: false,
      },
    ] as Row[],
    device: switchConfig() as Row,
    zones: [
      {
        _id: "z-int",
        name: "Internal",
        zone_key: "internal",
        network_ids: ["net-default"],
      },
      { _id: "z-ext", name: "External", zone_key: "external", network_ids: [] },
      { _id: "z-gw", name: "Gateway", zone_key: "gateway", network_ids: [] },
      { _id: "z-vpn", name: "Vpn", zone_key: "vpn", network_ids: [] },
    ] as Row[],
    policies: (options.bareFirewall
      ? [{ _id: "p-0", name: "Allow All Traffic" }]
      : [structuredClone(builtIn)]) as Row[],
    clients: [] as Row[],
    writes: [] as string[],
    violations: [] as string[],
    deviceReads: 0,
    linkUp: true,
    nextId: 1,
    nextIndex: 10001,
  }
  const id = (prefix: string) => `${prefix}-${state.nextId++}`

  const deviceState = () => {
    const base = switchState([{ idx: 6, up: state.linkUp, speed: 1000 }])
    const overrides = (state.device.port_overrides ?? []) as Row[]
    return {
      ...base,
      _id: state.device._id,
      adopted: state.device.adopted,
      port_overrides: state.device.port_overrides,
      port_table: (base.port_table ?? []).map((port) => ({
        ...port,
        is_uplink: options.uplink === true,
        portconf_id:
          overrides.find((o) => o.port_idx === port.port_idx)?.portconf_id ??
          port.portconf_id,
      })),
    }
  }
  const stored = (policy: Row): Row =>
    options.dropDomains && policy.destination?.web_domains
      ? {
          ...policy,
          destination: {
            ...policy.destination,
            matching_target: "ANY",
            web_domains: undefined,
          },
        }
      : policy

  const checkInvariants = (after: string) => {
    const names = state.policies.map((p) => p.name)
    const denies = DENIES.every(
      (name) => state.policies.find((p) => p.name === name)?.enabled === true,
    )
    const web = state.policies.find((p) => p.name.includes("https to"))
    if (web?.enabled === true && !denies) {
      state.violations.push(`HTTPS allow on without every deny, after ${after}`)
    }
    for (const name of DENIES) {
      const deny = state.policies.find((p) => p.name === name)
      if (deny && deny.enabled !== true) {
        state.violations.push(
          `${name} is present but not enabled, after ${after}`,
        )
      }
    }
    if (
      web?.enabled === true &&
      (web.destination?.matching_target !== "WEB" ||
        (web.destination?.web_domains ?? []).length === 0)
    ) {
      state.violations.push(
        `HTTPS allow on without its domain match, after ${after}`,
      )
    }
    const block = state.policies.find((p) => p.name.includes("block private"))
    if (web?.enabled === true && block && !(block.index < web.index)) {
      state.violations.push(
        `private block is not ahead of the HTTPS allow, after ${after}`,
      )
    }
    const runnerProfile = state.profiles.find((p) => p.name === "Runner access")
    const attached = ((state.device.port_overrides ?? []) as Row[]).some(
      (o) => o.portconf_id === runnerProfile?._id,
    )
    const complete =
      NAMES.every((name) => names.includes(name)) &&
      web?.enabled === true &&
      denies
    if (attached && runnerProfile && !complete) {
      state.violations.push(
        `Mac attached before isolation was complete, after ${after}`,
      )
    }
  }
  const write = (label: string) => {
    state.writes.push(label)
    if (options.failWrite === state.writes.length) {
      throw new Error(
        `injected failure on write ${state.writes.length}: ${label}`,
      )
    }
  }
  const settle = (label: string) => checkInvariants(label)

  const session = {
    get: async (path: string) => {
      switch (path) {
        case `${LEGACY}/stat/sysinfo`:
          return {
            data: [{ version: options.version ?? "11.1.61", build: "x" }],
          }
        case `${LEGACY}/rest/networkconf`:
          return { data: state.networks }
        case `${LEGACY}/rest/portconf`:
          return { data: state.profiles }
        case `${LEGACY}/stat/device`:
          state.deviceReads++
          return { data: [deviceState()] }
        case `${LEGACY}/stat/sta`:
          return { data: state.clients }
        case `${V2}/firewall/zone`:
          return state.zones
        case `${V2}/firewall-policies`:
          if (
            options.failListAfter !== undefined &&
            state.writes.length > options.failListAfter
          ) {
            throw new Error("injected failure reading the policies")
          }
          return options.bareFirewall
            ? state.policies
            : [
                ...state.policies,
                ...routerRules(
                  state.zones,
                  state.policies,
                  options.returnRules,
                ),
              ]
      }
      throw new Error(`GET ${path}`)
    },
    post: async (path: string, body: Row) => {
      write(`POST ${path}`)
      if (path === `${LEGACY}/rest/networkconf`) {
        const row = { ...body, _id: id("net") }
        state.networks.push(row)
        return { data: [row] }
      }
      if (path === `${LEGACY}/rest/portconf`) {
        const row = { ...body, _id: id("prof") }
        state.profiles.push(row)
        return { data: [row] }
      }
      if (path === `${V2}/firewall/zone`) {
        const row = { ...body, _id: id("z") }
        state.zones.push(row)
        options.onZoneCreated?.(state)
        return row
      }
      if (path === `${V2}/firewall-policies`) {
        refuseAsRouter("POST", path, body, state.zones)
        const row = stored({ ...body, _id: id("p"), index: state.nextIndex++ })
        if (body.destination?.matching_target === "WEB" && body.enabled) {
          state.violations.push("created enabled")
        }
        state.policies.push(row)
        settle(`POST ${body.name}`)
        return row
      }
      throw new Error(`POST ${path}`)
    },
    put: async (path: string, body: Row) => {
      write(`PUT ${path}`)
      const target = path.split("/").pop()
      if (path.includes("/rest/device/")) {
        state.device = { ...state.device, ...body }
      } else if (path.includes("/firewall/zone/")) {
        Object.assign(state.zones.find((z) => z._id === target) ?? {}, body)
      } else if (path.includes("/firewall-policies/")) {
        const row = state.policies.find((p) => p._id === target) ?? {}
        refuseAsRouter("PUT", path, { ...row, ...body }, state.zones)
        Object.assign(row, stored({ ...row, ...body }))
      } else if (path.includes("/rest/networkconf/")) {
        Object.assign(state.networks.find((n) => n._id === target) ?? {}, body)
      } else if (path.includes("/rest/portconf/")) {
        Object.assign(state.profiles.find((p) => p._id === target) ?? {}, body)
      } else throw new Error(`PUT ${path}`)
      settle(`PUT ${path}`)
      return {}
    },
    delete: async (path: string) => {
      write(`DELETE ${path}`)
      const target = path.split("/").pop()
      if (path.includes("/firewall-policies/")) {
        state.policies = state.policies.filter((p) => p._id !== target)
      } else if (path.includes("/firewall/zone/")) {
        state.zones = state.zones.filter((z) => z._id !== target)
      } else if (path.includes("/rest/portconf/")) {
        state.profiles = state.profiles.filter((p) => p._id !== target)
      } else if (path.includes("/rest/networkconf/")) {
        state.networks = state.networks.filter((n) => n._id !== target)
        for (const zone of state.zones) {
          zone.network_ids = (zone.network_ids ?? []).filter(
            (n: string) => n !== target,
          )
        }
      } else throw new Error(`DELETE ${path}`)
      return {}
    },
  }
  return { state, session: session as unknown as UnifiSession }
}

type Controller = ReturnType<typeof fakeController>

const MAC_PORT = { switchMac: SWITCH, port: 6 }

const go = async (
  controller: Controller,
  mode: Parameters<typeof run>[0],
  env: NodeJS.ProcessEnv,
  extra: {
    ports?: boolean
    remote?: Remote
    sshHost?: string
    linked?: boolean
  } = {},
) => {
  // A rollback is run once the Mac is off its port, unless a test says not.
  if (env.RUNNER_MAC_STOPPED && !extra.linked) {
    controller.state.linkUp = false
  }
  const lines: string[] = []
  const ok = await run(mode, {
    session: controller.session,
    ports: extra.ports === false ? [] : [MAC_PORT],
    sources,
    env,
    out: (line) => lines.push(line),
    remote: extra.remote,
    sshHost: extra.sshHost ?? MAC_ADDRESS,
    reach: reachTargets({
      private: [
        { label: "the NAS", host: "10.9.0.30", port: 443 },
        { label: "the Kubernetes API", host: "10.9.0.10", port: 6443 },
      ],
    }),
  })
  return { ok, text: lines.join("\n") }
}

const APPLY = { UNIFI_RUNNER: "apply" }
const CABLED = { ...APPLY, RUNNER_MAC_CABLED: "confirmed" }
const ours = (controller: Controller): Row[] =>
  controller.state.policies.filter((p) => p.name.startsWith(PREFIX))
const byName = (controller: Controller, suffix: string): Row =>
  ours(controller).find((p) => p.name === `${PREFIX}${suffix}`) as Row
const runnerProfile = (controller: Controller): Row | undefined =>
  controller.state.profiles.find((p) => p.name === "Runner access")

describe("plan", () => {
  test("fails for a switch the controller lists but has not adopted", async () => {
    const controller = fakeController()
    controller.state.device = { ...controller.state.device, adopted: false }

    const { text } = await go(controller, "plan", {})

    expect(text).toContain("FAIL")
    expect(text).toContain("the switch is adopted")
  })

  test("reads only and says what it would create", async () => {
    const controller = fakeController()

    const { ok, text } = await go(controller, "plan", {})

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain('would: create network "Runners"')
    expect(text).toContain("192.168.40.1/24")
    expect(text).toContain(
      'would: create policy "Runner network - https to GitHub and package sources"',
    )
    expect(text).toContain("PAUSED until the Mac is cabled")
  })

  test("fails when the controller shows none of the fields apply writes", async () => {
    const controller = fakeController({ bareFirewall: true })

    const { ok, text } = await go(controller, "plan", {})

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - the controller shows the fields this preflight lists on existing objects (it does not list every field apply writes), bar those only confirmed after writing (not seen:",
    )
    expect(text).toContain("policy.destination.zone_id")
  })

  test("fails when only part of the fields are seen, such as no profile that says how it treats tagged VLANs", async () => {
    const controller = fakeController()
    for (const profile of controller.state.profiles) {
      delete profile.tagged_vlan_mgmt
    }

    const { ok, text } = await go(controller, "plan", {})

    expect(ok).toBe(false)
    expect(text).toContain("profile.tagged_vlan_mgmt")
  })

  test("a version this was not written for fails the plan itself, and apply refuses before any write", async () => {
    const controller = fakeController({ version: "10.2.1" })

    const planned = await go(controller, "plan", {})
    expect(planned.ok).toBe(false)
    expect(planned.text).toContain(
      "FAIL - the Network application version is one this was written for",
    )

    await expect(go(controller, "apply", APPLY)).rejects.toThrow(
      "Network application 10.2.1 is not one this was written for",
    )
    await expect(
      go(controller, "apply", { UNIFI_RUNNER: "remove" }),
    ).rejects.toThrow("not one this was written for")
    expect(controller.state.writes).toEqual([])
  })

  test("apply without UNIFI_RUNNER=apply writes nothing", async () => {
    const controller = fakeController()

    const { text } = await go(controller, "apply", {})

    expect(controller.state.writes).toEqual([])
    expect(text).toContain("HELD: nothing was written")
  })
})

describe("apply", () => {
  test("creates the network with gateway, DHCP and no IPv6, its zone and the profile", async () => {
    const controller = fakeController()

    const { ok } = await go(controller, "apply", APPLY)

    const network = controller.state.networks.find((n) => n.name === "Runners")
    const zone = controller.state.zones.find((z) => z.name === "Runners")
    expect(ok).toBe(true)
    expect(network).toMatchObject({
      purpose: "corporate",
      vlan: 40,
      ip_subnet: "192.168.40.1/24",
      dhcpd_enabled: true,
      dhcpd_start: "192.168.40.100",
      dhcpd_stop: "192.168.40.199",
      ipv6_interface_type: "none",
    })
    expect(zone?.network_ids).toEqual([network?._id])
    expect(runnerProfile(controller)).toMatchObject({
      native_networkconf_id: network?._id,
      tagged_vlan_mgmt: "block_all",
    })
  })

  test("writes the policies in the order they must be evaluated", async () => {
    const controller = fakeController()

    await go(controller, "apply", APPLY)

    expect(ours(controller).map((p) => p.name)).toEqual(NAMES)
  })

  test("allows only DNS to the gateway's own address and HTTPS by name out, with every private range blocked first", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const runners = controller.state.zones.find(
      (z) => z.name === "Runners",
    )?._id

    const outboundAllows = ours(controller).filter(
      (p) => p.action === "ALLOW" && p.source.zone_id === runners,
    )
    const privateBlock = byName(controller, "block private addresses")
    const https = byName(controller, "https to GitHub and package sources")

    expect(outboundAllows.map((p) => p.name)).toEqual([
      `${PREFIX}dns to the gateway`,
      `${PREFIX}https to GitHub and package sources`,
    ])
    expect(byName(controller, "dns to the gateway").destination).toMatchObject({
      zone_id: "z-gw",
      matching_target: "IP",
      ips: ["192.168.40.1"],
      port: "53",
    })
    expect(https).toMatchObject({ enabled: true, ip_version: "IPV4" })
    expect(https.destination).toMatchObject({
      matching_target: "WEB",
      port: "443",
    })
    expect(https.destination.web_domains).toContain("github.com")
    // macOS updates: the Mac gets none once its port moves unless Apple's servers are named
    expect(https.destination.web_domains).toEqual(
      expect.arrayContaining(["apple.com", "cdn-apple.com"]),
    )
    expect(privateBlock.destination.ips).toEqual([
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "169.254.0.0/16",
    ])
    expect(privateBlock.index).toBeLessThan(https.index)
    expect(byName(controller, "block to External").index).toBeGreaterThan(
      https.index,
    )
  })

  test("the catch-all blocks cover IPv6 too, so IPv6 has no way out", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)

    const blocks = ours(controller).filter((p) => p.name.includes("block to "))

    expect(blocks).toHaveLength(4)
    for (const block of blocks) {
      expect(block).toMatchObject({
        action: "BLOCK",
        ip_version: "BOTH",
        protocol: "all",
      })
    }
  })

  test("lets SSH in from the cluster node, firstmate and the captain's computers, to port 22 of the runner network", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)

    const ssh = ours(controller).filter((p) => p.name.includes("ssh from"))

    expect(ssh.map((p) => p.source.ips)).toEqual([
      ["10.9.0.10"],
      ["10.9.0.11"],
      ["10.9.0.20", "10.9.0.21"],
    ])
    for (const policy of ssh) {
      expect(policy).toMatchObject({
        action: "ALLOW",
        protocol: "tcp",
        source: { zone_id: "z-int", matching_target: "IP" },
        destination: { port: "22" },
      })
    }
  })

  test("a second apply changes nothing", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain("nothing to change")
  })

  test.each([
    [
      "a disabled policy",
      (p: Row) => {
        p.enabled = false
      },
    ],
    [
      "a changed IP version",
      (p: Row) => {
        p.ip_version = "BOTH"
      },
    ],
    [
      "a changed connection state",
      (p: Row) => {
        p.connection_state_type = "CUSTOM"
      },
    ],
    [
      "an inverted protocol match",
      (p: Row) => {
        p.match_opposite_protocol = true
      },
    ],
    [
      "a stale network restriction on the source",
      (p: Row) => {
        p.source.network_ids = ["net-iot"]
      },
    ],
    [
      "an inverted address match",
      (p: Row) => {
        p.destination.match_opposite_ips = true
      },
    ],
  ])("%s is brought back in place, keeping its order", async (_name, drift) => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const dns = byName(controller, "dns to the gateway")
    const index = dns.index
    drift(dns)
    controller.state.writes.length = 0

    const { ok } = await go(controller, "apply", APPLY)

    expect(ok).toBe(true)
    // Only the drifted policy is written, with no Mac on the port.
    expect(controller.state.writes).toEqual([
      `PUT ${V2}/firewall-policies/${dns._id}`,
    ])
    expect(controller.state.violations).toEqual([])
    expect(dns).toMatchObject({
      enabled: true,
      ip_version: "IPV4",
      connection_state_type: "ALL",
    })
    expect(dns.source.network_ids ?? []).toEqual([])
    expect(dns.index).toBe(index)
  })

  test("a policy whose target type changed loses its stale domain list instead of keeping it", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const https = byName(controller, "https to GitHub and package sources")
    https.destination.matching_target = "ANY"
    controller.state.writes.length = 0

    const { ok } = await go(controller, "apply", APPLY)

    expect(ok).toBe(true)
    expect(https.destination.matching_target).toBe("WEB")
    expect(https.enabled).toBe(true)
  })

  test("a network with DHCP switched off is brought back", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const network = controller.state.networks.find(
      (n) => n.name === "Runners",
    ) as Row
    network.dhcpd_enabled = false

    const { ok } = await go(controller, "apply", APPLY)

    expect(ok).toBe(true)
    expect(network.dhcpd_enabled).toBe(true)
  })

  test.each([
    [
      "a network named Runners that is not ours",
      (c: Controller) =>
        c.state.networks.push({
          _id: "net-x",
          name: "Runners",
          purpose: "corporate",
          vlan: 50,
          ip_subnet: "192.168.50.1/24",
        }),
      "FAIL - existing network",
    ],
    [
      "another network on VLAN 40",
      (c: Controller) =>
        c.state.networks.push({
          _id: "net-y",
          name: "Cameras",
          purpose: "corporate",
          vlan: 40,
          ip_subnet: "192.168.40.1/24",
        }),
      "used by Cameras",
    ],
    [
      "a zone named Runners that is empty",
      (c: Controller) =>
        c.state.zones.push({ _id: "z-x", name: "Runners", network_ids: [] }),
      "FAIL - existing zone",
    ],
    [
      "a port profile named Runner access with another native network",
      (c: Controller) =>
        c.state.profiles.push({
          _id: "prof-x",
          name: "Runner access",
          native_networkconf_id: "net-iot",
        }),
      "FAIL - existing port profile",
    ],
    [
      "an unknown policy with our name prefix",
      (c: Controller) =>
        c.state.policies.push({
          _id: "p-x",
          name: `${PREFIX}something else`,
          action: "ALLOW",
        }),
      "FAIL - every policy named",
    ],
  ])("%s stops the run without a write", async (_name, setup, expected) => {
    const controller = fakeController()
    setup(controller)

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain(expected)
    expect(controller.state.writes).toEqual([])
  })

  test("a policy with one of our names that is not tied to the runner zone is not adopted", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const dns = byName(controller, "dns to the gateway")
    dns.source.zone_id = "z-int"
    dns.destination.zone_id = "z-gw"
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - every policy named")
    expect(controller.state.writes).toEqual([])
  })

  test("a private block that was lost and would be recreated behind the HTTPS allow stops the run", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    controller.state.policies = controller.state.policies.filter(
      (p) => p.name !== `${PREFIX}block private addresses`,
    )
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("would be added after")
    expect(controller.state.writes).toEqual([])
  })

  test("holds the Mac's port until it is cabled, then assigns it and keeps the other overrides", async () => {
    const controller = fakeController()
    controller.state.device = switchConfig([
      { port_idx: 1, portconf_id: "x", name: "uplink", poe_mode: "off" },
    ])

    const first = await go(controller, "apply", APPLY)
    expect(first.text).toContain("HELD: PAUSED until the Mac is cabled")
    expect(controller.state.device.port_overrides).toHaveLength(1)

    await go(controller, "apply", CABLED)

    expect(controller.state.device.port_overrides).toEqual([
      { port_idx: 1, portconf_id: "x", name: "uplink", poe_mode: "off" },
      { port_idx: 6, portconf_id: runnerProfile(controller)?._id },
    ])
    expect(controller.state.violations).toEqual([])
  })

  test("refuses a port that is an uplink, even on the default profile", async () => {
    const controller = fakeController({ uplink: true })

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL: the Mac (ac:8b:a9:00:00:01 port 6): the port is not an uplink",
    )
    expect(controller.state.device.port_overrides).toEqual([])
  })

  test("does not attach the Mac when a fresh read shows something else allows traffic into the runner zone", async () => {
    const controller = fakeController({
      onZoneCreated: (state) =>
        state.policies.push({
          _id: "p-open",
          name: "Allow all to runners",
          enabled: true,
          action: "ALLOW",
          source: { zone_id: "z-int" },
          destination: {
            zone_id: state.zones.at(-1).id ?? state.zones.at(-1)._id,
          },
        }),
    })

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain(
      "another policy allows traffic into or out of the runner zone: Allow all to runners",
    )
    expect(
      controller.state.policies.find((p) => p.name.includes("https to"))
        ?.enabled ?? false,
    ).toBe(false)
    expect(controller.state.device.port_overrides).toEqual([])
  })
})

describe("what apply writes", () => {
  test("blocks every new connection in from each other zone after the SSH allows, and lets replies through", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)

    const runners = controller.state.zones.find((z) => z.name === "Runners")
    const names = ours(controller).map((p) => p.name)
    for (const zone of ["Internal", "External", "Gateway", "Vpn"]) {
      const block = byName(controller, `block from ${zone}`)
      expect(block.action).toBe("BLOCK")
      expect(block.destination.zone_id).toBe(runners?._id)
      expect(block.connection_state_type).toBe("CUSTOM")
      expect(block.connection_states).toEqual(["NEW", "INVALID"])
      expect(names.indexOf(block.name)).toBeGreaterThan(
        names.indexOf(`${PREFIX}ssh from the captain's computers`),
      )
    }
  })

  test("leaves the replies to DNS and HTTPS to the router's own rules, and asks for a return rule only for SSH", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)

    const allows = ours(controller).filter((p) => p.action === "ALLOW")

    expect(
      allows.filter((p) => p.create_allow_respond).map((p) => p.name),
    ).toEqual(NAMES.filter((name) => name.includes("ssh from")))
    for (const { source, destination } of allows.filter(
      (p) => !p.create_allow_respond,
    )) {
      const back = ours(controller).filter(
        (p) =>
          p.source.zone_id === destination.zone_id &&
          p.destination.zone_id === source.zone_id,
      )
      expect(back.map((p) => p.connection_states)).toEqual([["NEW", "INVALID"]])
    }
  })

  test("refuses the port when the assignment changed after the plan, and writes nothing", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    controller.state.device.port_overrides = [
      { port_idx: 6, portconf_id: "prof-someone-else" },
    ]
    controller.state.writes.length = 0

    await expect(
      applyPortSteps(controller.session, [MAC_PORT], {
        cabled: true,
        sources,
        versionKnown: true,
      }),
    ).rejects.toBeInstanceOf(StopError)
    expect(controller.state.writes).toEqual([])
  })
})

describe("matching by name", () => {
  const web = (controller: Controller): Row | undefined =>
    controller.state.policies.find((p) => p.name.includes("https to"))

  test("a controller that drops the domain list gets no HTTPS allow, and the run stops with the question", async () => {
    const controller = fakeController({ dropDomains: true })

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("Ask the captain whether general HTTPS")
    expect(web(controller)?.enabled ?? false).toBe(false)
    expect(
      ours(controller).filter(
        (p) =>
          p.action === "ALLOW" && p.destination?.port === "443" && p.enabled,
      ),
    ).toEqual([])
    expect(ours(controller).map((p) => p.name)).toContain(
      `${PREFIX}block to External`,
    )
    expect(controller.state.violations).toEqual([])
  })

  test("a controller that rejects the WEB matching target by name asks the by-name question", async () => {
    const controller = fakeController()
    const post = controller.session.post.bind(controller.session)
    controller.session.post = (async (path: string, body: Row) => {
      if (body.destination?.matching_target === "WEB") {
        throw new Error(
          "UniFi POST failed (HTTP 400): unknown matching_target WEB",
        )
      }
      return post(path, body)
    }) as typeof controller.session.post

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("unknown matching_target WEB")
    expect(text).toContain("Ask the captain whether general HTTPS")
    expect(web(controller)).toBeUndefined()
  })

  test("a write whose result cannot be read leaves the HTTPS rule disabled and says so", async () => {
    const writesBeforeRead = 12
    const controller = fakeController({ failListAfter: writesBeforeRead })

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(web(controller)?.enabled).toBe(false)
  })

  test("a rule that reads back with no enabled field is never taken as disabled, and is never enabled", async () => {
    const controller = fakeController()
    const get = controller.session.get.bind(controller.session)
    controller.session.get = (async (path: string) => {
      const answer = (await get(path)) as Row[] | { data: Row[] }
      if (!path.endsWith("/firewall-policies") || !Array.isArray(answer)) {
        return answer
      }
      return answer.map((p) =>
        p.name.includes("https to") ? { ...p, enabled: undefined } : p,
      )
    }) as typeof controller.session.get

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(controller.state.writes.filter((w) => w.startsWith("PUT"))).toEqual(
      [],
    )
    expect(web(controller)?.enabled).toBe(false)
    expect(controller.state.device.port_overrides).toEqual([])
  })

  test("an enable whose answer is lost is reported as unconfirmed and keeps the Mac off", async () => {
    const controller = fakeController()
    const put = controller.session.put.bind(controller.session)
    controller.session.put = (async (path: string, body: Row) => {
      if (
        body.destination?.matching_target === "WEB" &&
        body.enabled === true
      ) {
        await put(path, body)
        throw new Error("the answer to the enable was lost")
      }
      return put(path, body)
    }) as typeof controller.session.put

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(text).not.toContain("left disabled")
    expect(controller.state.device.port_overrides).toEqual([])
  })

  test("a failure while enabling the rule puts it back to disabled", async () => {
    const controller = fakeController()
    const put = controller.session.put.bind(controller.session)
    controller.session.put = (async (path: string, body: Row) => {
      if (
        body.destination?.matching_target === "WEB" &&
        body.enabled === true
      ) {
        throw new Error("injected failure enabling")
      }
      return put(path, body)
    }) as typeof controller.session.put

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(web(controller)?.enabled).toBe(false)
  })
})

describe("an interrupted apply, retried", () => {
  /**
   * The rule: a failed or half-confirmed write never leaves the HTTPS allow
   * on without every deny, or the Mac attached before the isolation is
   * complete, and a retry converges. Every write of a clean apply is visited,
   * once failing before it takes effect and once taking effect but losing the
   * answer, so a handled failure that ends the run cleanly is retried too.
   */
  const losing = (controller: Controller, at: number): void => {
    for (const method of ["post", "put", "delete"] as const) {
      const original = controller.session[method].bind(controller.session)
      ;(controller.session as any)[method] = async (...args: unknown[]) => {
        const done = await (original as any)(...args)
        if (controller.state.writes.length === at) {
          throw new Error(`injected: the answer to write ${at} was lost`)
        }
        return done
      }
    }
  }

  test.each([
    [APPLY, "failing before it takes effect"],
    [CABLED, "failing before it takes effect"],
    [APPLY, "losing the answer"],
    [CABLED, "losing the answer"],
  ])(
    "whichever write is interrupted (%j, %s), nothing unsafe is left and a retry converges",
    async (env, how) => {
      const clean = fakeController()
      await go(clean, "apply", env)
      const total = clean.state.writes.length
      expect(total).toBeGreaterThan(10)

      for (let at = 1; at <= total; at++) {
        const controller = fakeController(
          how === "losing the answer" ? {} : { failWrite: at },
        )
        if (how === "losing the answer") {
          losing(controller, at)
        }
        await go(controller, "apply", env).catch(() => undefined)
        expect(controller.state.violations).toEqual([])

        const retry = fakeController()
        Object.assign(retry.state, controller.state, { writes: [] })
        const second = await go(retry, "apply", env)
        expect([at, second.ok, second.text]).toEqual([at, true, second.text])
        expect(retry.state.violations).toEqual([])
        expect(ours(retry).map((p) => p.name)).toEqual(NAMES)
        expect(
          byName(retry, "https to GitHub and package sources").enabled,
        ).toBe(true)
      }
    },
  )
})

const REMOVE = { UNIFI_RUNNER: "remove", RUNNER_MAC_STOPPED: "confirmed" }

describe("rollback", () => {
  test("refuses to touch the Mac's port until the Mac is said to be stopped, and writes nothing", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", {
      UNIFI_RUNNER: "remove",
    })

    expect(ok).toBe(false)
    expect(text).toContain("RUNNER_MAC_STOPPED=confirmed")
    expect(controller.state.writes).toEqual([])
  })

  test("keeps the firewall while a client is still on the runner network", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.clients.push({ mac: "aa:bb:cc:00:00:01", ip: MAC_ADDRESS })

    const { text } = await go(controller, "apply", REMOVE)

    expect(text).toContain("client(s) are still on it")
    expect(ours(controller).length).toBeGreaterThan(0)
  })

  test("keeps the firewall while another profile still uses the network", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    const net = controller.state.networks.find((n) => n.name === "Runners")
    controller.state.profiles.push({
      _id: "prof-other",
      name: "Other",
      native_networkconf_id: net?._id,
    })

    const { text } = await go(controller, "apply", REMOVE)

    expect(text).toContain('"Other" still uses it')
    expect(ours(controller).length).toBeGreaterThan(0)
  })

  test("refuses before changing anything when a policy under our prefix is not exactly ours, or a name is listed twice", async () => {
    for (const foreign of [
      { name: `${PREFIX}allow the camera`, to: "z-int" },
      // A managed name, but with zone ends this did not make.
      { name: `${PREFIX}block to Internal`, to: "z-ext" },
    ]) {
      const controller = fakeController()
      await go(controller, "apply", CABLED)
      const zone = controller.state.zones.find((z) => z.name === "Runners")
      controller.state.policies.push({
        _id: "p-foreign",
        name: foreign.name,
        action: "ALLOW",
        source: { zone_id: zone?._id },
        destination: { zone_id: foreign.to },
      })
      controller.state.writes.length = 0

      const removed = await go(controller, "apply", REMOVE)
      expect(removed.ok).toBe(false)
      expect(removed.text).toContain("not exactly one this made")
      expect(controller.state.writes).toEqual([])

      const applied = await go(controller, "apply", CABLED)
      expect(applied.ok).toBe(false)
      expect(applied.text).toContain("FAIL - every policy named")
      expect(controller.state.writes).toEqual([])
    }

    const again = fakeController()
    await go(again, "apply", CABLED)
    again.state.policies.push({
      ...structuredClone(byName(again, "block private addresses")),
      _id: "p-twice",
    })
    again.state.writes.length = 0
    const twice = await go(again, "apply", REMOVE)
    expect(twice.ok).toBe(false)
    expect(twice.text).toContain("listed twice")
    expect(again.state.writes).toEqual([])
  })

  test("releases only the configured port and keeps the firewall while another port holds the profile", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    const profile = runnerProfile(controller)
    controller.state.device.port_overrides = [
      ...(controller.state.device.port_overrides ?? []),
      { port_idx: 9, portconf_id: profile?._id },
    ]

    const { text } = await go(controller, "apply", REMOVE)

    const left = controller.state.device.port_overrides as Row[]
    expect(left.some((o) => o.port_idx === 6)).toBe(false)
    expect(left.find((o) => o.port_idx === 9)?.portconf_id).toBe(profile?._id)
    expect(text).toContain("is still on a port")
    expect(ours(controller).length).toBeGreaterThan(0)
  })

  test("refuses to guess the Mac's port when none is configured but a port holds the profile", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", REMOVE, {
      ports: false,
    })

    expect(ok).toBe(false)
    expect(text).toContain("no port is configured")
    expect(controller.state.writes).toEqual([])
  })

  test("puts the port back on a controller that has no All profile, keeping the port's own settings", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.profiles = controller.state.profiles.filter(
      (p) => p.name !== "All",
    )
    const overrides = controller.state.device.port_overrides as Row[]
    const mine = overrides.find((o) => o.port_idx === 6) as Row
    mine.name = "mac mini"

    const { ok } = await go(controller, "apply", REMOVE)

    expect(ok).toBe(true)
    expect(controller.state.device.port_overrides).toEqual([
      { port_idx: 6, name: "mac mini" },
    ])
    expect(ours(controller)).toEqual([])
  })

  test("removes the network when no port holds the profile and the Mac was not confirmed stopped", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)

    const { ok } = await go(controller, "apply", { UNIFI_RUNNER: "remove" })

    expect(ok).toBe(true)
    expect(ours(controller)).toEqual([])
  })

  test("removes what apply made, detaching the Mac's port before the firewall goes, and nothing that is not ours", async () => {
    const controller = fakeController()
    controller.state.policies.push({
      _id: "p-keep",
      name: "Block cameras",
      action: "BLOCK",
      source: { zone_id: "z-int" },
      destination: { zone_id: "z-ext" },
    })
    await go(controller, "apply", CABLED)
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", REMOVE)

    expect(ok).toBe(true)
    expect(text).toContain('done: deleted network "Runners"')
    expect(controller.state.networks.map((n) => n.name)).toEqual([
      "Default",
      "IoT",
    ])
    expect(controller.state.zones.map((z) => z.name)).toEqual([
      "Internal",
      "External",
      "Gateway",
      "Vpn",
    ])
    expect(controller.state.profiles.map((p) => p.name)).toEqual(["All"])
    expect(controller.state.policies.map((p) => p._id)).toEqual([
      "p-0",
      "p-keep",
    ])
    expect(controller.state.device.port_overrides).toEqual([])
    const firstDelete = controller.state.writes.findIndex((w) =>
      w.startsWith("DELETE"),
    )
    const portWrite = controller.state.writes.findIndex((w) =>
      w.includes("/rest/device/"),
    )
    expect(portWrite).toBeGreaterThanOrEqual(0)
    expect(portWrite).toBeLessThan(firstDelete)
  })

  test("keeps a port's name and other settings when it puts the port back", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    const profile = runnerProfile(controller) as Row
    controller.state.device.port_overrides = [
      {
        port_idx: 6,
        portconf_id: profile._id,
        name: "mac mini",
        poe_mode: "off",
      },
    ]

    await go(controller, "apply", REMOVE)

    expect(controller.state.device.port_overrides).toEqual([
      {
        port_idx: 6,
        portconf_id: "prof-all",
        name: "mac mini",
        poe_mode: "off",
      },
    ])
  })

  test("keeps a network, profile and zone named like ours that this did not make", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "net-x",
      name: "Runners",
      purpose: "corporate",
      vlan: 50,
      ip_subnet: "192.168.50.1/24",
    })
    controller.state.profiles.push({
      _id: "prof-x",
      name: "Runner access",
      native_networkconf_id: "net-x",
    })
    controller.state.zones.push({
      _id: "z-x",
      name: "Runners",
      network_ids: ["net-x"],
    })

    const { text } = await go(controller, "apply", { UNIFI_RUNNER: "remove" })

    expect(text).toContain('KEPT: network "Runners" is not the one this made')
    expect(text).toContain(
      'KEPT: port profile "Runner access" is not the one this made',
    )
    expect(text).toContain('KEPT: zone "Runners" is not the one this made')
    expect(controller.state.writes).toEqual([])
  })
})

describe("verify", () => {
  const OPEN = "Connection to host port 443 [tcp/https] succeeded!\n"
  const TIMEOUT =
    "nc: connect to host port 443 (tcp) failed: Operation timed out\n"

  /** The Mac's side: its route, `curl` for the names it may reach and `nc` for the rest. */
  const mac =
    (
      options: {
        addr?: string
        gw?: string
        dhcp?: string
        dns?: string
        udpDns?: { code: number; output: string }
        /** The interface the Mac's route to a host leaves through, when not en0. */
        via?: Record<string, string>
        nc?: Record<string, { output: string; code: number }>
        https?: Record<string, { output: string; code: number }>
      } = {},
    ): Remote =>
    async (command) => {
      if (command.includes("ipconfig getifaddr")) {
        return {
          code: 0,
          output: `if=en0\naddr=${options.addr ?? MAC_ADDRESS}\ngw=${options.gw ?? "192.168.40.1"}\ndhcp=${options.dhcp ?? "192.168.40.1"}\n`,
        }
      }
      if (command.startsWith("dig ") && command.includes("@8.8.8.8")) {
        if (!command.includes("+notcp")) {
          throw new Error("the UDP probe must not fall back to TCP")
        }
        return (
          options.udpDns ?? {
            code: 9,
            output:
              ";; communications error to 8.8.8.8#53: timed out\n;; no servers could be reached\n",
          }
        )
      }
      if (command.startsWith("dig ")) {
        return { code: 0, output: options.dns ?? "140.82.112.3\n" }
      }
      const route = /^route -n get (\S+)/.exec(command)
      if (route) {
        return {
          code: 0,
          output: `${options.via?.[route[1] as string] ?? "en0"}\n`,
        }
      }
      const curl = /https:\/\/(\S+)\//.exec(command)
      if (curl) {
        return (
          options.https?.[curl[1] as string] ?? { code: 0, output: "http=200" }
        )
      }
      const nc = /nc -4 -vz -G 3 -s \S+ (\S+) (\d+)/.exec(command)
      const key = `${nc?.[1]}:${nc?.[2]}`
      return options.nc?.[key] ?? { code: 1, output: TIMEOUT }
    }

  const applied = async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.clients.push({
      mac: "aa:bb:cc:00:00:01",
      ip: MAC_ADDRESS,
      sw_mac: SWITCH,
      sw_port: 6,
    })
    return controller
  }

  test("passes when the Mac is on the runner network, github and a package source open, and every private address and other name stays silent", async () => {
    const controller = await applied()

    const { ok, text } = await go(controller, "verify", {}, { remote: mac() })

    expect(text).toContain("All ")
    expect(ok).toBe(true)
  })

  test("fails when a private address answers", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({ nc: { "10.9.0.30:443": { code: 0, output: OPEN } } }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - from the runner network, the NAS is silent (saw: answered)",
    )
  })

  test("fails when a private address refuses, because a refusal is an answer", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({
          nc: {
            "10.9.0.30:443": {
              code: 1,
              output:
                "nc: connect to 10.9.0.30 port 443 (tcp) failed: Connection refused\n",
            },
          },
        }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain("the NAS is silent (saw: refused)")
  })

  test("fails when a timeout and a refusal are in the same output", async () => {
    const controller = await applied()

    const { ok } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({
          nc: {
            "10.9.0.30:443": {
              code: 1,
              output: `${TIMEOUT}nc: connect to 10.9.0.30 port 443 (tcp) failed: Connection refused\n`,
            },
          },
        }),
      },
    )

    expect(ok).toBe(false)
  })

  test("fails when a public name that is not on the list opens", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({ nc: { "example.com:443": { code: 0, output: OPEN } } }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain("not on the list is silent (saw: answered)")
  })

  test("fails when an allowed name does not answer a real HTTPS request", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({
          https: {
            "pypi.org": {
              code: 28,
              output: "curl: (28) Connection timed out http=000",
            },
          },
        }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "pypi.org, a package source answers an HTTPS request (saw: status none)",
    )
  })

  test("fails, and tests nothing else, when the Mac cannot be reached over SSH", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: async () => ({
          code: 255,
          output: "ssh: connect to host: Operation timed out",
        }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - the Mac could not be reached over SSH")
    expect(text).not.toContain("is silent")
  })

  test.each([
    ["an address outside the runner network", { addr: "10.9.0.99" }],
    [
      "a default route that does not go to the runner gateway",
      { gw: "10.9.0.1" },
    ],
  ])("fails when the Mac has %s", async (_name, options) => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac(options),
        sshHost: ("addr" in options ? options.addr : undefined) ?? MAC_ADDRESS,
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - the Mac's default route leaves through an address in the runner network",
    )
  })

  test("fails when SSH went to a different machine than the one on the runner network, or to a name", async () => {
    const controller = await applied()

    for (const sshHost of ["192.168.40.150", "mac.local"]) {
      const { ok, text } = await go(
        controller,
        "verify",
        {},
        { remote: mac(), sshHost },
      )
      expect(ok).toBe(false)
      expect(text).toContain("FAIL - RUNNER_MAC_SSH is that address")
    }
  })

  test.each([
    [
      "the lease came from another DHCP server",
      { dhcp: "192.168.1.1" },
      "DHCP lease came from the runner gateway",
    ],
    [
      "the gateway does not answer DNS",
      { dns: ";; connection timed out\n" },
      "answers a DNS query",
    ],
  ])("fails when %s", async (_name, options, text) => {
    const controller = await applied()

    const result = await go(controller, "verify", {}, { remote: mac(options) })

    expect(result.ok).toBe(false)
    expect(result.text).toContain(`FAIL - the`)
    expect(result.text).toContain(text)
  })

  test("fails when the Mac's route to a target leaves through another interface, so the probe says nothing about the runner network", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      { remote: mac({ via: { "10.9.0.30": "en1" } }) },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "the NAS: the Mac's route to it leaves through the runner interface (saw en1)",
    )
    expect(text).not.toContain("the NAS is silent")
  })

  test("binds every probe to the runner address and ignores proxies", async () => {
    const controller = await applied()
    const commands: string[] = []
    const inner = mac()

    await go(
      controller,
      "verify",
      {},
      {
        remote: async (command) => {
          commands.push(command)
          return inner(command)
        },
      },
    )

    const probes = commands.filter((c) => /^(curl|nc) /.test(c))
    expect(probes.length).toBeGreaterThan(5)
    for (const probe of probes) {
      expect(probe).toContain(MAC_ADDRESS)
      expect(probe).toContain(probe.startsWith("curl") ? "--noproxy" : "nc -4")
    }
  })

  test("fails on an unknown controller version", async () => {
    const controller = fakeController({ version: "10.2.1" })

    const { ok, text } = await go(controller, "verify", {}, { remote: mac() })

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - the Network application version")
  })

  test("fails when a zone's new connections into the runner network are not blocked", async () => {
    const controller = await applied()
    controller.state.policies = controller.state.policies.filter(
      (p) => p.name !== `${PREFIX}block from External`,
    )

    const { ok, text } = await go(controller, "verify", {}, { remote: mac() })

    expect(ok).toBe(false)
    expect(text).toContain(`FAIL - policy "${PREFIX}block from External"`)
  })

  test("fails when no Mac is named, since nothing was tested from the runner network", async () => {
    const controller = await applied()

    const { ok, text } = await go(controller, "verify", {})

    expect(ok).toBe(false)
    expect(text).toContain("RUNNER_MAC_SSH is not set")
  })

  test("fails when no port is listed for the Mac", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      { remote: mac(), ports: false },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - the Mac's port is listed in runner ports.json",
    )
  })

  test("fails on the controller when something else allows traffic into the runner zone", async () => {
    const controller = await applied()
    controller.state.policies.push({
      _id: "p-open",
      name: "Allow everything to runners",
      enabled: true,
      action: "ALLOW",
      source: { zone_id: "z-int" },
      destination: {
        zone_id: controller.state.zones.find((z) => z.name === "Runners")?._id,
      },
    })

    const { ok, text } = await go(controller, "verify", {}, { remote: mac() })

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - no other policy allows traffic into or out of",
    )
  })

  test("fails when the policies are not in the planned order", async () => {
    const controller = await applied()
    byName(controller, "https to GitHub and package sources").index = 1

    const { ok, text } = await go(controller, "verify", {}, { remote: mac() })

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - the policies are evaluated in the planned order",
    )
  })

  test("fails when the zone also holds another network, or the network lost its DHCP", async () => {
    const controller = await applied()
    controller.state.zones
      .find((z) => z.name === "Runners")
      ?.network_ids.push("net-iot")

    const zone = await go(controller, "verify", {}, { remote: mac() })
    expect(zone.ok).toBe(false)
    expect(zone.text).toContain(
      'FAIL - zone "Runners" holds the runner network and nothing else',
    )

    controller.state.zones.find((z) => z.name === "Runners")?.network_ids.pop()
    ;(
      controller.state.networks.find((n) => n.name === "Runners") as Row
    ).dhcpd_enabled = false
    const dhcp = await go(controller, "verify", {}, { remote: mac() })
    expect(dhcp.ok).toBe(false)
    expect(dhcp.text).toContain("FAIL - network is ours and as planned")
  })

  test("RUNNER_VERIFY=controller still fails, because the Mac was not asked", async () => {
    const controller = await applied()

    const { ok, text } = await go(controller, "verify", {
      RUNNER_VERIFY: "controller",
    })

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - the runner network was tested from the Mac")
  })
})

describe("probe", () => {
  test("prints the firewall's field names and what is missing, and writes nothing", async () => {
    const controller = fakeController()

    const { ok, text } = await go(controller, "probe", {})

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain("policy fields: _id, action, connection_state_type")
    expect(text).toContain("no policy matches by domain yet")
    expect(text).toContain(
      "Compatibility: every field the preflight lists is seen",
    )
  })

  test("names the fields it did not see when the firewall shows none", async () => {
    const controller = fakeController({ bareFirewall: true })

    const { text } = await go(controller, "probe", {})

    expect(text).toContain(
      "Compatibility: NOT seen on any existing object: policy.",
    )
  })
})

describe("round three repairs", () => {
  const UDP_ANSWER = { code: 0, output: "140.82.112.3\n" }
  const REFUSED = {
    code: 9,
    output: ";; communications error to 8.8.8.8#53: connection refused\n",
  }
  const probed = async (
    options: {
      udpDns?: { code: number; output: string }
      client?: Row | null
    } = {},
  ) => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    if (options.client !== null) {
      controller.state.clients.push(
        options.client ?? {
          mac: "aa:bb:cc:00:00:01",
          ip: MAC_ADDRESS,
          sw_mac: SWITCH,
          sw_port: 6,
        },
      )
    }
    const remote: Remote = async (command) => {
      if (command.includes("ipconfig getifaddr")) {
        return {
          code: 0,
          output: `if=en0\naddr=${MAC_ADDRESS}\ngw=192.168.40.1\ndhcp=192.168.40.1\n`,
        }
      }
      if (command.startsWith("dig ") && command.includes("@8.8.8.8")) {
        return (
          options.udpDns ?? {
            code: 9,
            output: ";; communications error to 8.8.8.8#53: timed out\n",
          }
        )
      }
      if (command.startsWith("dig ")) {
        return { code: 0, output: "140.82.112.3\n" }
      }
      if (command.startsWith("route ")) {
        return { code: 0, output: "en0\n" }
      }
      if (command.includes("curl")) {
        return { code: 0, output: "http=200" }
      }
      return {
        code: 1,
        output:
          "nc: connect to host port 443 (tcp) failed: Operation timed out\n",
      }
    }
    return go(controller, "verify", {}, { remote })
  }

  test("verify passes when a UDP DNS query to a public resolver times out", async () => {
    const { ok, text } = await probed()
    expect(text).toContain(
      "a UDP DNS query to a public DNS resolver, 8.8.8.8 gets no answer (saw: silent)",
    )
    expect(ok).toBe(true)
  })

  test("verify fails when a UDP DNS query to a public resolver is answered", async () => {
    const { ok, text } = await probed({ udpDns: UDP_ANSWER })
    expect(ok).toBe(false)
    expect(text).toContain("gets no answer (saw: answered)")
  })

  test("verify fails when a UDP DNS query is refused, because a refusal is an answer", async () => {
    const { ok, text } = await probed({ udpDns: REFUSED })
    expect(ok).toBe(false)
    expect(text).toContain("gets no answer (saw: refused)")
  })

  test("verify fails when the controller lists no client at the probed address", async () => {
    const { ok, text } = await probed({ client: null })
    expect(ok).toBe(false)
    expect(text).toContain("FAIL - the controller lists a client at")
  })

  test("verify fails when the client at the probed address is on another port", async () => {
    const { ok, text } = await probed({
      client: {
        mac: "aa:bb:cc:00:00:01",
        ip: MAC_ADDRESS,
        sw_mac: SWITCH,
        sw_port: 3,
      },
    })
    expect(ok).toBe(false)
    expect(text).toContain("FAIL - the client at")
  })

  test("a run reads stat/device once per observation, so the port decision is one moment", async () => {
    const controller = fakeController()
    const { observeRunner } = await import("../apply")
    const before = controller.state.deviceReads

    await observeRunner(controller.session)

    expect(controller.state.deviceReads - before).toBe(1)
  })

  const failWebCreate = (controller: Controller, message: string) => {
    const post = controller.session.post.bind(controller.session)
    controller.session.post = (async (path: string, body: Row) => {
      if (body?.name?.includes("https to")) {
        throw new Error(message)
      }
      return post(path, body)
    }) as typeof controller.session.post
  }

  test("a lost answer on the HTTPS rule is an unknown outcome, not a controller that cannot match by name", async () => {
    const controller = fakeController()
    failWebCreate(controller, "socket hang up")

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(text).not.toContain("cannot match HTTPS by name")
    expect(controller.state.violations).toEqual([])
  })

  test("a controller rejection of the HTTPS rule does not propose general HTTPS", async () => {
    const controller = fakeController()
    failWebCreate(controller, "POST firewall-policies failed: HTTP 400")

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("the controller rejected the HTTPS rule")
    expect(text).not.toContain("whether general HTTPS")
    expect(controller.state.violations).toEqual([])
  })

  test.each([
    `{"code":"api.err.MissingFirewallDestinationMatchingTargetType","message":"Missing Firewall policy destination matching target type"}`,
    "invalid matching_target_type SPECIFIC",
  ])(
    "a refusal of how the domain match is given does not propose general HTTPS: %s",
    async (answer) => {
      const controller = fakeController()
      failWebCreate(controller, `UniFi POST failed (HTTP 400): ${answer}`)

      const { ok, text } = await go(controller, "apply", CABLED)

      expect(ok).toBe(false)
      expect(text).toContain("the controller rejected the HTTPS rule")
      expect(text).not.toContain("whether general HTTPS")
      expect(controller.state.violations).toEqual([])
    },
  )

  test("a rule stored with another difference but its domain list is not the by-name question", async () => {
    const controller = fakeController()
    const post = controller.session.post.bind(controller.session)
    controller.session.post = (async (path: string, body: Row) =>
      post(
        path,
        body.destination?.matching_target === "WEB"
          ? { ...body, protocol: "udp" }
          : body,
      )) as typeof controller.session.post

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("though its domain list is there")
    expect(text).not.toContain("whether general HTTPS")
    expect(
      byName(controller, "https to GitHub and package sources").enabled,
    ).toBe(false)
  })

  test("verify fails when a UDP DNS reply is followed by a timeout", async () => {
    const { ok, text } = await probed({
      udpDns: {
        code: 9,
        output:
          "140.82.112.3\n;; communications error to 8.8.8.8#53: timed out\n",
      },
    })
    expect(ok).toBe(false)
    expect(text).toContain("gets no answer (saw: answered)")
  })

  // The third stat/device read of this run is the one right before the write.
  const READ_BEFORE_WRITE = 3
  const tamperBeforeWrite = (
    controller: Controller,
    change: (state: Controller["state"]) => void,
  ) => {
    const get = controller.session.get.bind(controller.session)
    let reads = 0
    controller.session.get = (async (path: string) => {
      const answer = await get(path)
      if (path.endsWith("/stat/device") && ++reads === READ_BEFORE_WRITE) {
        change(controller.state)
      }
      return answer
    }) as typeof controller.session.get
  }

  test("a link that drops between the decision and the write stops the assignment, with the overrides unchanged", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    tamperBeforeWrite(controller, (state) => {
      state.linkUp = false
    })
    const before = structuredClone(controller.state.device.port_overrides)

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("changed while this ran")
    expect(controller.state.device.port_overrides).toEqual(before)
  })

  test("an override someone adds between the decision and the write is kept", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    tamperBeforeWrite(controller, (state) => {
      state.device = {
        ...state.device,
        port_overrides: [{ port_idx: 2, name: "someone else's change" }],
      }
    })

    const { ok } = await go(controller, "apply", CABLED)

    expect(ok).toBe(true)
    const overrides = controller.state.device.port_overrides as Row[]
    expect(overrides.find((o) => o.port_idx === 2)?.name).toBe(
      "someone else's change",
    )
    expect(overrides.find((o) => o.port_idx === 6)?.portconf_id).toBe(
      runnerProfile(controller)?._id,
    )
  })

  test("a rule with a managed name but another action is not ours: plan and rollback refuse, nothing is written", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    byName(controller, "dns to the gateway").action = "BLOCK"
    controller.state.writes.length = 0

    const applied = await go(controller, "apply", CABLED)
    const removed = await go(controller, "apply", REMOVE)

    expect(applied.ok).toBe(false)
    expect(applied.text).toContain("FAIL - every policy named")
    expect(removed.ok).toBe(false)
    expect(removed.text).toContain("not exactly one this made")
    expect(controller.state.writes).toEqual([])
  })

  test("rollback keeps the zone and the denies while an ordinary rule of someone else refers to the zone", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    const zone = controller.state.zones.find((z) => z.name === "Runners")
    controller.state.policies.push({
      _id: "p-other",
      name: "Allow the lab",
      action: "ALLOW",
      source: { zone_id: "z-int" },
      destination: { zone_id: zone?._id },
    })

    const { text } = await go(controller, "apply", REMOVE)

    expect(text).toContain('"Allow the lab" refers to the zone')
    expect(ours(controller).length).toBeGreaterThan(0)
    expect(controller.state.zones.map((z) => z.name)).toContain("Runners")
  })

  test("rollback does not touch a port that still shows a link", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", REMOVE, {
      linked: true,
    })

    expect(ok).toBe(false)
    expect(text).toContain("still shows a link")
    expect(controller.state.writes).toEqual([])
  })

  test("verify fails when a truncated UDP DNS reply is followed by a timeout, or an empty reply comes back", async () => {
    for (const reply of [
      {
        code: 9,
        output:
          ";; Truncated, retrying in TCP mode.\n;; communications error to 8.8.8.8#53: timed out\n",
      },
      { code: 0, output: "" },
    ]) {
      const { ok } = await probed({ udpDns: reply })
      expect(ok).toBe(false)
    }
  })

  test("a zone added to a converged setup gets its two blocks appended, in order, and nothing else moves", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    controller.state.zones.push({
      _id: "z-lab",
      name: "Lab",
      zone_key: "lab",
      network_ids: [],
    })
    const before = new Map(ours(controller).map((p) => [p.name, p.index]))
    controller.state.writes.length = 0

    const { ok } = await go(controller, "apply", APPLY)

    expect(ok).toBe(true)
    // Two new blocks and no other write.
    expect(controller.state.writes).toHaveLength(2)
    expect(controller.state.writes.every((w) => w.startsWith("POST"))).toBe(
      true,
    )
    for (const [name, index] of before) {
      expect(ours(controller).find((p) => p.name === name)?.index).toBe(index)
    }
    expect(byName(controller, "block to Lab").index).toBeGreaterThan(
      byName(controller, "block from Vpn").index,
    )
    expect(
      controller.state.violations.filter((v) => v.includes("HTTPS allow on")),
    ).toEqual([])
  })

  test("policies that must come first are checked only against the rules they can contest", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    // A reversed pair on the same zone pair is refused.
    byName(controller, "block private addresses").index = 20000
    controller.state.writes.length = 0
    const swapped = await go(controller, "apply", APPLY)
    expect(swapped.ok).toBe(false)
    expect(swapped.text).toContain("is evaluated before")
    expect(controller.state.writes).toEqual([])
  })

  test("a block for another zone pair may sit anywhere relative to an allow it cannot contest", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    byName(controller, "block to Internal").index = 5

    const { ok } = await go(controller, "plan", {})

    expect(ok).toBe(true)
  })

  test("only an observed UDP timeout is silence: a local probe error or a bare summary is not", () => {
    const timeout =
      ";; communications error to 8.8.8.8#53: timed out\n;; no servers could be reached\n"
    expect(classifyDns(timeout, 9)).toBe("silent")
    expect(classifyDns(";; no servers could be reached\n", 9)).toBe("unknown")
    expect(
      classifyDns("dig: couldn't bind to address 192.168.40.101\n", 10),
    ).toBe("unknown")
    expect(classifyDns(timeout, 0)).toBe("unknown")
    // The BIND 9.10.6 that macOS ships words the timeout differently.
    expect(
      classifyDns(";; connection timed out; no servers could be reached\n", 9),
    ).toBe("silent")
  })

  test("an explicit unsupported-domain error asks the by-name question, and a generic 400 does not", async () => {
    const controller = fakeController()
    failWebCreate(
      controller,
      "UniFi POST failed (HTTP 400): invalid matching_target WEB",
    )

    const { text } = await go(controller, "apply", CABLED)

    expect(text).toContain("whether general HTTPS")
  })

  test("a rule of ours that is not exactly ours appearing after the plan stops a repair before any write", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    byName(controller, "block to External").enabled = false
    const get = controller.session.get.bind(controller.session)
    let policyReads = 0
    controller.session.get = (async (path: string) => {
      const answer = await get(path)
      if (path.endsWith("/firewall-policies") && ++policyReads === 2) {
        // Someone swaps the action of a managed name after the plan's read.
        byName(controller, "dns to the gateway").action = "BLOCK"
      }
      return answer
    }) as typeof controller.session.get
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("not exactly one this made")
    expect(byName(controller, "block to External").enabled).toBe(false)
  })

  test.each([
    [
      "an SSH allow with another source",
      (c: Controller) => {
        const ssh = byName(c, "ssh from firstmate")
        ssh.source = { ...ssh.source, ips: ["203.0.113.9"] }
      },
    ],
    [
      "a disabled deny",
      (c: Controller) => {
        byName(c, "block to External").enabled = false
      },
    ],
    [
      "a network without DHCP",
      (c: Controller) => {
        c.state.networks.find((n) => n.name === "Runners")!.dhcpd_enabled =
          false
      },
    ],
  ])(
    "%s is not repaired while the Mac is on the port",
    async (_name, drift) => {
      const controller = fakeController()
      await go(controller, "apply", CABLED)
      drift(controller)
      controller.state.writes.length = 0

      const { ok, text } = await go(controller, "apply", CABLED)

      expect(ok).toBe(false)
      expect(text).toContain("the Mac is on the runner port")
      expect(controller.state.writes).toEqual([])
    },
  )

  // The switch can report the profile on a port that has no override.
  const reportAttached = (controller: Controller) => {
    const profile = runnerProfile(controller) as Row
    controller.state.device.port_overrides = []
    const get = controller.session.get.bind(controller.session)
    controller.session.get = (async (path: string) => {
      const answer = (await get(path)) as { data: Row[] }
      if (!path.endsWith("/stat/device")) {
        return answer
      }
      return {
        data: answer.data.map((device) => ({
          ...device,
          port_table: (device.port_table ?? []).map((port: Row) =>
            port.port_idx === 6 ? { ...port, portconf_id: profile._id } : port,
          ),
        })),
      }
    }) as typeof controller.session.get
  }

  test("a port the switch reports on the runner profile is attached even with no override", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    reportAttached(controller)
    controller.state.networks.find((n) => n.name === "Runners")!.dhcpd_enabled =
      false
    controller.state.writes.length = 0

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("the Mac is on the runner port")
    expect(controller.state.writes).toEqual([])
  })

  test("rollback keeps the policies while the switch reports the profile on a port", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    reportAttached(controller)
    controller.state.writes.length = 0

    await go(controller, "apply", REMOVE)

    expect(
      controller.state.writes.filter((w) => w.startsWith("DELETE")),
    ).toEqual([])
  })

  test("an HTTPS row whose id is not the one the controller returned is not deleted or enabled", async () => {
    const controller = fakeController()
    const post = controller.session.post.bind(controller.session)
    controller.session.post = (async (path: string, body: Row) => {
      const row = (await post(path, body)) as Row
      if (body.destination?.matching_target !== "WEB") {
        return row
      }
      // The answer names another row, and the stored one lost its domains.
      row.destination = { ...row.destination, web_domains: [] }
      return { ...row, _id: "p-someone-else" }
    }) as typeof controller.session.post

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(
      controller.state.writes.filter((w) => w.startsWith("DELETE")),
    ).toEqual([])
    expect(
      byName(controller, "https to GitHub and package sources").enabled,
    ).toBe(false)
  })

  test.each([
    [
      "renamed, domains lost",
      (row: Row) => {
        row.name = "someone else's rule"
        row.destination = { ...row.destination, web_domains: [] }
      },
    ],
    [
      "renamed, fields intact",
      (row: Row) => {
        row.name = "someone else's rule"
      },
    ],
    [
      "moved to another source zone, domains lost",
      (row: Row) => {
        row.source = { ...row.source, zone_id: "z-elsewhere" }
        row.destination = { ...row.destination, web_domains: [] }
      },
    ],
  ])(
    "the HTTPS row's id comes back as a row that is not ours (%s): not deleted, not enabled",
    async (_name, change) => {
      const controller = fakeController()
      const post = controller.session.post.bind(controller.session)
      controller.session.post = (async (path: string, body: Row) => {
        const row = (await post(path, body)) as Row
        if (body.destination?.matching_target === "WEB") {
          change(
            controller.state.policies.find((p) => p._id === row._id) as Row,
          )
        }
        return row
      }) as typeof controller.session.post

      const { ok, text } = await go(controller, "apply", CABLED)

      expect(ok).toBe(false)
      expect(text).toContain("could not be confirmed")
      expect(
        controller.state.writes.filter((w) => w.startsWith("DELETE")),
      ).toEqual([])
      expect(
        controller.state.writes.filter(
          (w) => w.startsWith("PUT") && w.includes("/firewall-policies/"),
        ),
      ).toEqual([])
      expect(controller.state.device.port_overrides).toEqual([])
    },
  )

  test("an enabled HTTPS row that reads back as not ours is not accepted", async () => {
    const controller = fakeController()
    const put = controller.session.put.bind(controller.session)
    controller.session.put = (async (path: string, body: Row) => {
      const answer = await put(path, body)
      if (body.destination?.matching_target === "WEB" && body.enabled) {
        const row = controller.state.policies.find(
          (p) => p._id === path.split("/").pop(),
        ) as Row
        row.name = "someone else's rule"
      }
      return answer
    }) as typeof controller.session.put

    const { ok, text } = await go(controller, "apply", CABLED)

    expect(ok).toBe(false)
    expect(text).toContain("could not be confirmed")
    expect(controller.state.device.port_overrides).toEqual([])
  })

  test("a runner whose setup is already complete is left alone while the Mac is on the port", async () => {
    const controller = fakeController()
    await go(controller, "apply", CABLED)
    controller.state.writes.length = 0

    const { ok } = await go(controller, "apply", CABLED)

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
  })

  test("an SSH allow that needs repair is rewritten once the Mac is off the port", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const ssh = byName(controller, "ssh from firstmate")
    ssh.source = { ...ssh.source, ips: ["203.0.113.9"] }

    const { ok } = await go(controller, "apply", APPLY)

    expect(ok).toBe(true)
    expect(ssh.source.ips).not.toContain("203.0.113.9")
  })

  test("a policy list that changes after the preflight keeps the HTTPS allow off", async () => {
    for (const change of [
      (c: Controller) => {
        c.state.policies.push({
          _id: "p-late",
          name: "Allow the lab",
          action: "ALLOW",
          enabled: true,
          source: { zone_id: "z-int" },
          destination: {
            zone_id: c.state.zones.find((z) => z.name === "Runners")?._id,
          },
        })
      },
      (c: Controller) => {
        byName(c, "block private addresses").index = 99999
      },
    ]) {
      const controller = fakeController()
      const post = controller.session.post.bind(controller.session)
      controller.session.post = (async (path: string, body: Row) => {
        const answer = await post(path, body)
        if (body.name?.includes("https to")) {
          change(controller)
        }
        return answer
      }) as typeof controller.session.post

      const { ok } = await go(controller, "apply", CABLED)

      expect(ok).toBe(false)
      expect(controller.state.violations).toEqual([])
      expect(
        controller.state.policies.find((p) => p.name.includes("https to"))
          ?.enabled,
      ).not.toBe(true)
    }
  })

  test("a policy with no zone at an end is not ours, even when the expected zone is missing too", () => {
    const runners = { _id: "z-run", name: "Runners", network_ids: [] }
    expect(
      isOurPolicy(
        {
          _id: "p",
          name: `${PREFIX}dns to the gateway`,
          action: "ALLOW",
          source: { zone_id: "z-run" },
        } as never,
        runners as never,
        [runners] as never,
      ),
    ).toBe(false)
  })
})
