import type { UnifiSession } from "@ha/unifi-client"

import {
  SWITCH,
  allProfile,
  defaultNetwork,
  switchConfig,
  switchState,
} from "../../storage/test-support/fixtures"

const LEGACY = "/proxy/network/api/s/default"
const V2 = "/proxy/network/v2/api/site/default"

type Row = Record<string, any>

/** The new node as its 1Password item would name it, and where it is plugged in. */
const NODE = { address: "10.9.0.40", hostname: "node-b" }
const NODE_PORT = 6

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
  index: 30000,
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

interface Write {
  method: "POST" | "PUT" | "DELETE"
  path: string
  body?: Row
}

interface Options {
  /** Throws on the Nth write, before it takes effect. */
  failWrite?: number
  /** Stores each written policy as this returns it: a controller that drops or changes fields. */
  store?: (policy: Row) => Row
  /** Fails policy reads once this many writes were made. */
  failReadAfter?: number
  /** Which policy writes are held to the router's refusals. Every one by default. */
  judged?: (policy: Row) => boolean
  /** Fails the Nth read of the policies, once. */
  failRead?: number
  /** Runs before every read, so a test can change what the next one sees. */
  beforeRead?: (state: State, path: string) => void
  /** Runs after every write that took effect. */
  afterWrite?: (state: State, write: Write) => void
}

/**
 * The error the router answers a policy write with, or nothing when it takes
 * it. The source's missing type is what a live Network 11 router answered
 * apply. The destination's code and the return rule's refusal are as public
 * UniFi clients report them from their own routers; the destination's message
 * text is made to match the source's.
 */
const refusal = (policy: Row, zones: Row[]): Row | undefined => {
  for (const side of ["source", "destination"] as const) {
    const end = policy[side]
    if (
      end?.matching_target !== "ANY" &&
      !["SPECIFIC", "OBJECT"].includes(end?.matching_target_type)
    ) {
      return {
        code:
          side === "source"
            ? "api.err.MissingFirewallPolicySourceMatchingTargetType"
            : "api.err.MissingFirewallDestinationMatchingTargetType",
        message: `Missing Firewall policy ${side} matching target type`,
      }
    }
  }
  const to = zones.find(
    (zone) => zone._id === policy.destination?.zone_id,
  )?.zone_key
  // Left out, the router takes it as true.
  if (
    policy.create_allow_respond !== false &&
    (policy.action !== "ALLOW" || to === "external" || to === "gateway")
  ) {
    return {
      code: "api.err.FirewallPolicyCreateRespondTrafficPolicyNotAllowed",
      message: "Firewall policy create respond traffic not allowed",
    }
  }
  return undefined
}

/**
 * An in-memory controller with the legacy endpoints and the v2 firewall ones,
 * one switch with the new node on it, and the zones a home setup has.
 */
const initialState = () => ({
  networks: [
    { ...structuredClone(defaultNetwork), networkgroup: "LAN" },
    {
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
    },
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
    { _id: "z-dmz", name: "Dmz", zone_key: "dmz", network_ids: [] },
  ] as Row[],
  policies: [structuredClone(builtIn)] as Row[],
  clients: [
    {
      mac: "02:00:00:00:00:40",
      ip: NODE.address,
      hostname: NODE.hostname,
      sw_mac: SWITCH,
      sw_port: NODE_PORT,
      network: "Default",
    },
  ] as Row[],
  /** What the switch itself reports for the node's port, beside its profile. */
  reported: {} as Row,
  writes: [] as Write[],
  nextId: 1,
  nextIndex: 10000,
})

type State = ReturnType<typeof initialState>

const fakeController = (options: Options = {}) => {
  const state = initialState()
  const id = (prefix: string) => `${prefix}-${state.nextId++}`
  const stored = (policy: Row): Row => options.store?.(policy) ?? policy

  const judge = (method: string, path: string, policy: Row): void => {
    const error =
      (options.judged?.(policy) ?? true)
        ? refusal(policy, state.zones)
        : undefined
    if (error) {
      throw new Error(
        `UniFi ${method} ${path} failed (HTTP 400): ${JSON.stringify({ code: error.code, details: {}, errorCode: 400, message: error.message })}`,
      )
    }
  }

  const deviceState = () => {
    const base = switchState([{ idx: NODE_PORT, up: true, speed: 2500 }])
    return {
      ...base,
      ...state.device,
      port_table: base.port_table?.map((port) => ({
        ...port,
        ...state.reported,
      })),
    }
  }

  const write = (entry: Write, apply: () => unknown) => {
    state.writes.push(entry)
    if (options.failWrite === state.writes.length) {
      throw new Error(`injected failure on write ${state.writes.length}`)
    }
    const result = apply()
    options.afterWrite?.(state, entry)
    return result
  }

  const collection = (
    path: string,
  ): { rows: () => Row[]; key: keyof State } => {
    if (path.includes("/firewall-policies")) {
      return { rows: () => state.policies, key: "policies" }
    }
    if (path.includes("/firewall/zone")) {
      return { rows: () => state.zones, key: "zones" }
    }
    if (path.includes("/rest/networkconf")) {
      return { rows: () => state.networks, key: "networks" }
    }
    if (path.includes("/rest/portconf")) {
      return { rows: () => state.profiles, key: "profiles" }
    }
    throw new Error(`no such collection: ${path}`)
  }

  let policyReads = 0
  const session = {
    get: async (path: string) => {
      options.beforeRead?.(state, path)
      if (path === `${V2}/firewall-policies`) {
        policyReads += 1
        if (options.failRead === policyReads) {
          throw new Error("injected failure reading the policies once")
        }
      }
      switch (path) {
        case `${LEGACY}/stat/sysinfo`:
          return { data: [{ version: "11.1.61" }] }
        case `${LEGACY}/rest/networkconf`:
          return { data: structuredClone(state.networks) }
        case `${LEGACY}/rest/portconf`:
          return { data: structuredClone(state.profiles) }
        case `${LEGACY}/stat/device`:
          return { data: [structuredClone(deviceState())] }
        case `${LEGACY}/stat/sta`:
          return { data: structuredClone(state.clients) }
        case `${V2}/firewall/zone`:
          return structuredClone(state.zones)
        case `${V2}/firewall-policies`:
          if (
            options.failReadAfter !== undefined &&
            state.writes.length >= options.failReadAfter
          ) {
            throw new Error("injected failure reading the policies")
          }
          return structuredClone(state.policies)
      }
      throw new Error(`GET ${path}`)
    },
    post: async (path: string, body: Row) =>
      write({ method: "POST", path, body }, () => {
        if (path === `${V2}/firewall-policies`) {
          judge("POST", path, body)
          const row = stored({
            ...body,
            _id: id("p"),
            index: state.nextIndex++,
          })
          state.policies.push(row)
          return row
        }
        const row = { ...body, _id: id("new") }
        collection(path).rows().push(row)
        return path === `${V2}/firewall/zone` ? row : { data: [row] }
      }),
    put: async (path: string, body: Row) =>
      write({ method: "PUT", path, body }, () => {
        const target = path.split("/").pop()
        const row = collection(path)
          .rows()
          .find((entry) => entry._id === target)
        if (!row) {
          throw new Error(`PUT ${path}: no such row`)
        }
        if (path.includes("/firewall-policies/")) {
          judge("PUT", path, { ...row, ...body })
        }
        Object.assign(
          row,
          path.includes("/firewall-policies/")
            ? stored({ ...row, ...body })
            : body,
        )
        return {}
      }),
    delete: async (path: string) =>
      write({ method: "DELETE", path }, () => {
        const target = path.split("/").pop()
        const { key } = collection(path)
        ;(state[key] as Row[]) = (state[key] as Row[]).filter(
          (entry) => entry._id !== target,
        )
        if (key === "networks") {
          for (const zone of state.zones) {
            zone.network_ids = zone.network_ids.filter(
              (entry: string) => entry !== target,
            )
          }
        }
        return {}
      }),
  }
  return { state, session: session as unknown as UnifiSession }
}

export type { Options, Row, State, Write }
export { NODE, NODE_PORT, fakeController }
