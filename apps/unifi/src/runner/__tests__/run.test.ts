import type { UnifiSession } from "@ha/unifi-client"

import {
  SWITCH,
  allProfile,
  defaultNetwork,
  switchConfig,
  switchState,
} from "../../storage/test-support/fixtures"
import type { SshSource } from "../config"
import type { Remote } from "../reach"
import { reachTargets } from "../reach"
import { run } from "../run"

const LEGACY = "/proxy/network/api/s/default"
const V2 = "/proxy/network/v2/api/site/default"

const sources: SshSource[] = [
  { label: "the cluster node", ips: ["10.9.0.10"] },
  { label: "firstmate", ips: ["10.9.0.11"] },
  { label: "the captain's computers", ips: ["10.9.0.20", "10.9.0.21"] },
]

type Row = Record<string, any>

/**
 * An in-memory controller with the legacy endpoints and the v2 firewall
 * ones. `dropDomains` makes it ignore the domain list of a policy, the way a
 * version without name matching would.
 */
const fakeController = (
  options: {
    version?: string
    dropDomains?: boolean
    bareFirewall?: boolean
  } = {},
) => {
  const zones: Row[] = [
    {
      _id: "z-int",
      name: "Internal",
      zone_key: "internal",
      network_ids: ["net-default"],
    },
    { _id: "z-ext", name: "External", zone_key: "external", network_ids: [] },
    { _id: "z-gw", name: "Gateway", zone_key: "gateway", network_ids: [] },
    { _id: "z-vpn", name: "Vpn", zone_key: "vpn", network_ids: [] },
  ]
  const state = {
    networks: [{ ...defaultNetwork }] as Row[],
    profiles: [{ ...allProfile }] as Row[],
    device: switchConfig() as Row,
    zones,
    policies: (options.bareFirewall
      ? [{ _id: "p-0", name: "Allow All Traffic" }]
      : [
          {
            _id: "p-0",
            name: "Allow Return Traffic",
            enabled: true,
            action: "ALLOW",
            protocol: "all",
            index: 10000,
            predefined: true,
            source: { zone_id: "z-int", matching_target: "ANY" },
            destination: { zone_id: "z-ext", matching_target: "ANY" },
          },
        ]) as Row[],
    writes: [] as string[],
    nextId: 1,
    nextIndex: 10001,
  }
  const id = (prefix: string) => `${prefix}-${state.nextId++}`
  const deviceState = () => {
    const base = switchState([{ idx: 6, up: true, speed: 1000 }])
    const overrides = (state.device.port_overrides ?? []) as Row[]
    return {
      ...base,
      port_table: (base.port_table ?? []).map((port) => ({
        ...port,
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
        case `${LEGACY}/rest/device`:
          return { data: [state.device] }
        case `${LEGACY}/stat/device`:
          return { data: [deviceState()] }
        case `${LEGACY}/stat/sta`:
          return { data: [] }
        case `${V2}/firewall/zone`:
          return state.zones
        case `${V2}/firewall-policies`:
          return state.policies
      }
      throw new Error(`GET ${path}`)
    },
    post: async (path: string, body: Row) => {
      state.writes.push(`POST ${path}`)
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
        return row
      }
      if (path === `${V2}/firewall-policies`) {
        const row = stored({ ...body, _id: id("p"), index: state.nextIndex++ })
        state.policies.push(row)
        return row
      }
      throw new Error(`POST ${path}`)
    },
    put: async (path: string, body: Row) => {
      state.writes.push(`PUT ${path}`)
      const target = path.split("/").pop()
      if (path.includes("/rest/device/")) {
        state.device = { ...state.device, ...body }
      } else if (path.includes("/firewall/zone/")) {
        Object.assign(state.zones.find((z) => z._id === target) ?? {}, body)
      } else if (path.includes("/firewall-policies/")) {
        const row = state.policies.find((p) => p._id === target) ?? {}
        Object.assign(row, stored({ ...row, ...body }))
      } else if (path.includes("/rest/networkconf/")) {
        Object.assign(state.networks.find((n) => n._id === target) ?? {}, body)
      } else if (path.includes("/rest/portconf/")) {
        Object.assign(state.profiles.find((p) => p._id === target) ?? {}, body)
      } else throw new Error(`PUT ${path}`)
      return {}
    },
    delete: async (path: string) => {
      state.writes.push(`DELETE ${path}`)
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
  extra: { ports?: boolean; remote?: Remote } = {},
) => {
  const lines: string[] = []
  const ok = await run(mode, {
    session: controller.session,
    ports: extra.ports === false ? [] : [MAC_PORT],
    sources,
    env,
    out: (line) => lines.push(line),
    remote: extra.remote,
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
const ours = (controller: Controller): Row[] =>
  controller.state.policies.filter((p) =>
    p.name.startsWith("Runner network - "),
  )

describe("plan", () => {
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

  test("fails when the controller's policies lack the keys apply writes", async () => {
    const controller = fakeController({ bareFirewall: true })

    const { ok, text } = await go(controller, "plan", {})

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - zone-based firewall is on")
  })

  test("apply without UNIFI_RUNNER=apply writes nothing", async () => {
    const controller = fakeController()

    const { text } = await go(controller, "apply", {})

    expect(controller.state.writes).toEqual([])
    expect(text).toContain("HELD: nothing was written")
  })

  test("a Network version this was not written for is refused before any write", async () => {
    const controller = fakeController({ version: "10.2.1" })

    await expect(go(controller, "apply", APPLY)).rejects.toThrow(
      "Network application 10.2.1 is not one this was written for",
    )
    await expect(
      go(controller, "apply", { UNIFI_RUNNER: "remove" }),
    ).rejects.toThrow("not one this was written for")
    expect(controller.state.writes).toEqual([])
  })
})

describe("apply", () => {
  test("creates the network with gateway and DHCP, its zone and the profile", async () => {
    const controller = fakeController()

    const { ok } = await go(controller, "apply", APPLY)

    const network = controller.state.networks.find((n) => n.name === "Runners")
    const zone = controller.state.zones.find((z) => z.name === "Runners")
    const profile = controller.state.profiles.find(
      (p) => p.name === "Runner access",
    )
    expect(ok).toBe(true)
    expect(network).toMatchObject({
      purpose: "corporate",
      vlan: 40,
      ip_subnet: "192.168.40.1/24",
      dhcpd_enabled: true,
      dhcpd_start: "192.168.40.100",
      dhcpd_stop: "192.168.40.199",
    })
    expect(zone?.network_ids).toEqual([network?._id])
    expect(profile).toMatchObject({
      native_networkconf_id: network?._id,
      tagged_vlan_mgmt: "block_all",
    })
  })

  test("writes the policies in the order they must be evaluated", async () => {
    const controller = fakeController()

    await go(controller, "apply", APPLY)

    expect(ours(controller).map((p) => p.name)).toEqual([
      "Runner network - ssh from the cluster node",
      "Runner network - ssh from firstmate",
      "Runner network - ssh from the captain's computers",
      "Runner network - dns to the gateway",
      "Runner network - block private addresses",
      "Runner network - https to GitHub and package sources",
      "Runner network - block to Internal",
      "Runner network - block to External",
      "Runner network - block to Gateway",
      "Runner network - block to Vpn",
    ])
  })

  test("allows only DNS to the gateway and HTTPS by name out, and blocks every private range first", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const runners = controller.state.zones.find(
      (z) => z.name === "Runners",
    )?._id
    const byName = (suffix: string) =>
      ours(controller).find(
        (p) => p.name === `Runner network - ${suffix}`,
      ) as Row

    const outboundAllows = ours(controller).filter(
      (p) => p.action === "ALLOW" && p.source.zone_id === runners,
    )
    const privateBlock = byName("block private addresses")
    const https = byName("https to GitHub and package sources")

    expect(outboundAllows.map((p) => p.name)).toEqual([
      "Runner network - dns to the gateway",
      "Runner network - https to GitHub and package sources",
    ])
    expect(byName("dns to the gateway").destination).toMatchObject({
      zone_id: "z-gw",
      port: "53",
    })
    expect(https.destination).toMatchObject({
      matching_target: "WEB",
      port: "443",
    })
    expect(https.destination.web_domains).toContain("github.com")
    expect(privateBlock.action).toBe("BLOCK")
    expect(privateBlock.destination.ips).toEqual([
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "169.254.0.0/16",
    ])
    expect(privateBlock.index).toBeLessThan(https.index)
    expect(byName("block to External").index).toBeGreaterThan(https.index)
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

  test("a policy that drifted is brought back in place, keeping its order", async () => {
    const controller = fakeController()
    await go(controller, "apply", APPLY)
    const dns = ours(controller).find((p) =>
      p.name.endsWith("dns to the gateway"),
    ) as Row
    const index = dns.index
    dns.enabled = false
    controller.state.writes.length = 0

    await go(controller, "apply", APPLY)

    expect(controller.state.writes).toEqual([
      `PUT ${V2}/firewall-policies/${dns._id}`,
    ])
    expect(dns.enabled).toBe(true)
    expect(dns.index).toBe(index)
  })

  test("a network named Runners that is not ours stops the run without a write", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "net-x",
      name: "Runners",
      purpose: "corporate",
      vlan: 50,
      ip_subnet: "192.168.50.1/24",
    })

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("FAIL - existing network")
    expect(controller.state.writes).toEqual([])
  })

  test("another network on VLAN 40 or on the same subnet stops the run", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "net-y",
      name: "Cameras",
      purpose: "corporate",
      vlan: 40,
      ip_subnet: "192.168.40.1/24",
    })

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("used by Cameras")
    expect(controller.state.writes).toEqual([])
  })

  test("an unknown policy with our name prefix stops the run", async () => {
    const controller = fakeController()
    controller.state.policies.push({
      _id: "p-x",
      name: "Runner network - something else",
      action: "ALLOW",
    })

    const { ok } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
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

    await go(controller, "apply", { ...APPLY, RUNNER_MAC_CABLED: "confirmed" })

    const profile = controller.state.profiles.find(
      (p) => p.name === "Runner access",
    )
    expect(controller.state.device.port_overrides).toEqual([
      { port_idx: 1, portconf_id: "x", name: "uplink", poe_mode: "off" },
      { port_idx: 6, portconf_id: profile?._id },
    ])
  })
})

describe("matching by name", () => {
  test("a controller that drops the domain list gets no HTTPS allow, and the run stops with the question", async () => {
    const controller = fakeController({ dropDomains: true })

    const { ok, text } = await go(controller, "apply", APPLY)

    expect(ok).toBe(false)
    expect(text).toContain("Ask the captain whether general HTTPS")
    expect(ours(controller).map((p) => p.name)).not.toContain(
      "Runner network - https to GitHub and package sources",
    )
    expect(
      ours(controller).filter(
        (p) => p.action === "ALLOW" && p.destination?.port === "443",
      ),
    ).toEqual([])
    expect(ours(controller).map((p) => p.name)).toContain(
      "Runner network - block to External",
    )
  })

  test("a controller that rejects the domain policy also stops with the question", async () => {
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
  })
})

describe("rollback", () => {
  test("removes what apply made and nothing that is not ours", async () => {
    const controller = fakeController()
    controller.state.policies.push({
      _id: "p-keep",
      name: "Block cameras",
      action: "BLOCK",
      source: { zone_id: "z-int" },
      destination: { zone_id: "z-ext" },
    })
    await go(controller, "apply", { ...APPLY, RUNNER_MAC_CABLED: "confirmed" })

    const { ok, text } = await go(controller, "apply", {
      UNIFI_RUNNER: "remove",
    })

    expect(ok).toBe(true)
    expect(text).toContain('done: deleted network "Runners"')
    expect(controller.state.networks.map((n) => n.name)).toEqual(["Default"])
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
  })

  test("keeps a network named Runners that is not the one this made", async () => {
    const controller = fakeController()
    controller.state.networks.push({
      _id: "net-x",
      name: "Runners",
      purpose: "corporate",
      vlan: 50,
      ip_subnet: "192.168.50.1/24",
    })

    const { text } = await go(controller, "apply", { UNIFI_RUNNER: "remove" })

    expect(text).toContain('KEPT: network "Runners" is not the one this made')
    expect(controller.state.networks.map((n) => n._id)).toContain("net-x")
  })
})

describe("verify", () => {
  /** The Mac's `nc -vz -G 3` output for each host:port, as macOS prints it. */
  const mac =
    (answers: Record<string, string>, code = 1): Remote =>
    async (command) => {
      const hostPort = /nc -vz -G 3 (\S+) (\d+)/.exec(command)
      const key = `${hostPort?.[1]}:${hostPort?.[2]}`
      return {
        code,
        output:
          answers[key] ??
          "nc: connect to host port (tcp) failed: Operation timed out\n",
      }
    }
  const open = "Connection to github.com port 443 [tcp/https] succeeded!\n"
  const refused =
    "nc: connect to 10.9.0.30 port 443 (tcp) failed: Connection refused\n"

  const applied = async () => {
    const controller = fakeController()
    await go(controller, "apply", { ...APPLY, RUNNER_MAC_CABLED: "confirmed" })
    return controller
  }

  test("passes when github opens and every private address and other name stays silent", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({ "github.com:443": open }),
      },
    )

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
        remote: mac({
          "github.com:443": open,
          "10.9.0.30:443":
            "Connection to 10.9.0.30 port 443 [tcp/https] succeeded!\n",
        }),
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
        remote: mac({ "github.com:443": open, "10.9.0.30:443": refused }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain("the NAS is silent (saw: refused)")
  })

  test("fails when a public name that is not on the list opens", async () => {
    const controller = await applied()

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({
          "github.com:443": open,
          "example.com:443":
            "Connection to example.com port 443 [tcp/https] succeeded!\n",
        }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain("not on the list is silent (saw: answered)")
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
  })

  test("fails when no Mac is named, since nothing was tested from the runner network", async () => {
    const controller = await applied()

    const { ok, text } = await go(controller, "verify", {})

    expect(ok).toBe(false)
    expect(text).toContain("RUNNER_MAC_SSH is not set")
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

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({ "github.com:443": open }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - no other policy allows traffic into or out of",
    )
  })

  test("fails when the policies are not in the planned order", async () => {
    const controller = await applied()
    const https = ours(controller).find((p) => p.name.includes("https")) as Row
    https.index = 1

    const { ok, text } = await go(
      controller,
      "verify",
      {},
      {
        remote: mac({ "github.com:443": open }),
      },
    )

    expect(ok).toBe(false)
    expect(text).toContain(
      "FAIL - the policies are evaluated in the planned order",
    )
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
  test("prints the firewall's field names and writes nothing", async () => {
    const controller = fakeController()

    const { ok, text } = await go(controller, "probe", {})

    expect(ok).toBe(true)
    expect(controller.state.writes).toEqual([])
    expect(text).toContain(
      "policy fields: _id, action, destination, enabled, index",
    )
    expect(text).toContain("no policy matches by domain yet")
  })
})
