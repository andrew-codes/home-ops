import type {
  FirewallPolicy,
  FirewallPolicyBody,
  FirewallPolicyEnd,
  FirewallZone,
  UnifiNetwork,
  UnifiPortProfile,
} from "@ha/unifi-client"

import type { Check } from "../ports"
import type { Observed } from "../storage/plan"
import { currentProfileId } from "../storage/plan"
import type { RunnerPort, SshSource } from "./config"
import { normalizeMac } from "./config"
import {
  ALLOWED_DOMAINS,
  KNOWN_MAJOR_VERSIONS,
  PRIVATE_RANGES,
  RUNNER,
} from "./settings"

interface RunnerObserved extends Observed {
  zones: FirewallZone[]
  policies: FirewallPolicy[]
}

type Step =
  | { kind: "create-network"; summary: string }
  | {
      kind: "update-network"
      summary: string
      id: string
      patch: Partial<UnifiNetwork>
    }
  | { kind: "create-zone"; summary: string }
  | { kind: "create-profile"; summary: string }
  | {
      kind: "update-profile"
      summary: string
      id: string
      patch: Partial<UnifiPortProfile>
    }
  | { kind: "ensure-policies"; summary: string }

interface PortStep {
  kind: "assign-port"
  summary: string
  target: RunnerPort
  deviceId: string
}

interface Plan {
  steps: Step[]
  checks: Check[]
  /** Policies that would be created or changed, by name. */
  policyChanges: string[]
  portSteps: PortStep[]
  portChecks: Check[]
  portsHeld: string[]
}

const managedProfileFields = (networkId: string) => ({
  forward: "native",
  native_networkconf_id: networkId,
  tagged_vlan_mgmt: "block_all",
  isolation: false,
})

const desiredNetwork = {
  name: RUNNER.networkName,
  purpose: "corporate",
  enabled: true,
  vlan_enabled: true,
  vlan: RUNNER.vlan,
  networkgroup: "LAN",
  ip_subnet: RUNNER.gatewaySubnet,
  dhcpd_enabled: true,
  dhcpd_start: RUNNER.dhcpStart,
  dhcpd_stop: RUNNER.dhcpStop,
  dhcpd_leasetime: RUNNER.leaseSeconds,
  ipv6_interface_type: "none",
}

const MANAGED_NETWORK_KEYS = [
  "enabled",
  "vlan_enabled",
  "dhcpd_enabled",
  "dhcpd_start",
  "dhcpd_stop",
  "dhcpd_leasetime",
  "ipv6_interface_type",
] as const

/** The one identity test for the network, used by plan, verify and rollback. */
const isOurNetwork = (network: UnifiNetwork): boolean =>
  network.purpose === desiredNetwork.purpose &&
  Number(network.vlan) === RUNNER.vlan &&
  network.ip_subnet === RUNNER.gatewaySubnet

/** The managed fields of our network that are not as wanted. Empty means converged. */
const networkDrift = (network: UnifiNetwork): Partial<UnifiNetwork> =>
  Object.fromEntries(
    MANAGED_NETWORK_KEYS.filter(
      (key) => network[key] !== desiredNetwork[key],
    ).map((key) => [key, desiredNetwork[key]]),
  )

const toInt = (ip: string): number =>
  ip.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0)

/** The first and last address a CIDR such as 192.168.40.1/24 covers. */
const span = (cidr: string): [number, number] | undefined => {
  const [ip, bits] = cidr.split("/")
  const prefix = Number(bits)
  if (!ip || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return undefined
  }
  const size = 2 ** (32 - prefix)
  const first = Math.floor(toInt(ip) / size) * size
  return [first, first + size - 1]
}

const overlaps = (a: string, b: string): boolean => {
  const left = span(a)
  const right = span(b)
  return (
    left !== undefined &&
    right !== undefined &&
    left[0] <= right[1] &&
    right[0] <= left[1]
  )
}

const zoneByKey = (
  zones: FirewallZone[],
  key: "external" | "gateway",
): FirewallZone | undefined =>
  zones.find(
    (zone) =>
      zone.zone_key?.toLowerCase() === key || zone.name.toLowerCase() === key,
  )

interface PolicyContext {
  runnersZone: string
  gatewayZone: string
  externalZone: string
  /** Every zone but the runners', in the controller's order. */
  otherZones: FirewallZone[]
  sources: SshSource[]
  internalZone: string
}

const policyBase = {
  enabled: true,
  ip_version: "IPV4",
  connection_state_type: "ALL",
  connection_states: [] as string[],
  logging: false,
  match_ip_sec: false,
  match_opposite_protocol: false,
  icmp_typename: "ANY",
  icmp_v6_typename: "ANY",
  schedule: { mode: "ALWAYS" },
}

const anyEnd = (zone: string, extra: Partial<FirewallPolicyEnd> = {}) => ({
  zone_id: zone,
  matching_target: "ANY",
  port_matching_type: "ANY",
  ...extra,
})

const policyName = (suffix: string): string => `${RUNNER.policyPrefix}${suffix}`

/**
 * The firewall policies of the runner network, in the order they must be
 * evaluated: SSH in, DNS to the gateway only, every private range blocked
 * before the one allow to the internet, then everything else out is blocked,
 * one policy for each other zone, and every new connection in from another
 * zone is blocked the same way.
 */
const desiredPolicies = (context: PolicyContext): Array<FirewallPolicyBody> => {
  const allow = {
    ...policyBase,
    action: "ALLOW",
    create_allow_respond: true,
  }
  const block = {
    ...policyBase,
    action: "BLOCK",
    create_allow_respond: false,
  }
  return [
    ...context.sources.map((source) => ({
      ...allow,
      name: policyName(`ssh from ${source.label}`),
      protocol: "tcp",
      source: anyEnd(context.internalZone, {
        matching_target: "IP",
        ips: source.ips,
      }),
      destination: anyEnd(context.runnersZone, {
        port_matching_type: "SPECIFIC",
        port: "22",
      }),
    })),
    {
      ...allow,
      name: policyName("dns to the gateway"),
      protocol: "tcp_udp",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(context.gatewayZone, {
        matching_target: "IP",
        ips: [RUNNER.gateway],
        port_matching_type: "SPECIFIC",
        port: "53",
      }),
    },
    {
      ...block,
      name: policyName("block private addresses"),
      protocol: "all",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(context.externalZone, {
        matching_target: "IP",
        ips: PRIVATE_RANGES,
      }),
    },
    {
      ...allow,
      name: policyName("https to GitHub and package sources"),
      protocol: "tcp",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(context.externalZone, {
        matching_target: "WEB",
        web_domains: ALLOWED_DOMAINS,
        port_matching_type: "SPECIFIC",
        port: "443",
      }),
    },
    // IPv6 has no allow anywhere, so the catch-all blocks cover both families.
    ...context.otherZones.map((zone) => ({
      ...block,
      ip_version: "BOTH",
      name: policyName(`block to ${zone.name}`),
      protocol: "all",
      source: anyEnd(context.runnersZone),
      destination: anyEnd(zone._id),
    })),
    // Nothing else may open a connection into the runner network. Replies to
    // what the runner started are not NEW, so they pass; the SSH allows above
    // are evaluated first.
    ...context.otherZones.map((zone) => ({
      ...block,
      ip_version: "BOTH",
      connection_state_type: "CUSTOM",
      connection_states: ["NEW", "INVALID"],
      name: policyName(`block from ${zone.name}`),
      protocol: "all",
      source: anyEnd(zone._id),
      destination: anyEnd(context.runnersZone),
    })),
  ]
}

/** What an end of a policy restricts when nothing is set: nothing. */
const END_DEFAULTS: Record<string, unknown> = {
  network_ids: [],
  client_macs: [],
  regions: [],
  app_ids: [],
  app_category_ids: [],
  ips: [],
  web_domains: [],
  match_opposite_ips: false,
  match_opposite_ports: false,
  match_opposite_networks: false,
}

const POLICY_FIELDS = [
  "enabled",
  "action",
  "protocol",
  "ip_version",
  "connection_state_type",
  "connection_states",
  "create_allow_respond",
  "logging",
  "match_ip_sec",
  "match_opposite_protocol",
  "icmp_typename",
  "icmp_v6_typename",
] as const

const wantedEnd = (end: FirewallPolicyEnd | undefined): FirewallPolicyEnd => ({
  ...END_DEFAULTS,
  ...end,
})

/** A value in a form two controller answers can be compared by. An omitted key reads as its empty value. */
const canon = (value: unknown, like: unknown): string => {
  const read =
    value ??
    (Array.isArray(like) ? [] : typeof like === "boolean" ? false : null)
  return JSON.stringify(Array.isArray(read) ? [...read].sort() : read)
}

/**
 * Whether a stored policy behaves as the wanted one: every field we write,
 * and every restriction an end could carry that we did not ask for, which
 * must be empty. A policy that differs in any of them is drift.
 */
const samePolicy = (
  found: FirewallPolicyBody,
  wanted: FirewallPolicyBody,
): boolean => {
  const topSame = POLICY_FIELDS.every(
    (key) => canon(found[key], wanted[key]) === canon(wanted[key], wanted[key]),
  )
  const scheduleSame =
    (found.schedule as { mode?: string } | undefined)?.mode ===
    (wanted.schedule as { mode?: string } | undefined)?.mode
  const endsSame = (["source", "destination"] as const).every((side) => {
    const want = wantedEnd(wanted[side])
    const have = (found[side] ?? {}) as Record<string, unknown>
    return Object.keys(want).every(
      (key) => canon(have[key], want[key]) === canon(want[key], want[key]),
    )
  })
  return topSame && scheduleSame && endsSame
}

type PolicyChange =
  | { kind: "create"; policy: FirewallPolicyBody }
  | { kind: "update"; id: string; policy: FirewallPolicyBody }

/**
 * What is left to do for the policies. A policy is ours by its name prefix
 * and its zone. Existing ones are rewritten whole in place, so their order
 * stays and no stale restriction survives, and are never created twice.
 */
const diffPolicies = (
  existing: FirewallPolicy[],
  wanted: FirewallPolicyBody[],
): PolicyChange[] =>
  wanted.flatMap((policy): PolicyChange[] => {
    const found = existing.find((entry) => entry.name === policy.name)
    if (!found) {
      return [{ kind: "create", policy }]
    }
    if (samePolicy(found, policy)) {
      return []
    }
    return [
      {
        kind: "update",
        id: found._id,
        policy: {
          ...found,
          ...policy,
          source: { ...found.source, ...wantedEnd(policy.source) },
          destination: {
            ...found.destination,
            ...wantedEnd(policy.destination),
          },
        },
      },
    ]
  })

/**
 * The controller evaluates by index and appends a new policy at the end. Ours
 * are only safe if the ones that exist keep the planned order and every
 * missing one belongs after them. Otherwise a recreated private block would sit
 * behind the HTTPS allow, so the run stops and the rollback is the way out.
 */
const orderProblem = (
  existing: FirewallPolicy[],
  wanted: FirewallPolicyBody[],
): string | undefined => {
  const present = wanted.flatMap((policy, at) => {
    const found = existing.find((entry) => entry.name === policy.name)
    return found ? [{ at, index: found.index, name: policy.name }] : []
  })
  const unindexed = present.find((entry) => typeof entry.index !== "number")
  if (unindexed) {
    return `the controller reports no order (index) for "${unindexed.name}"`
  }
  for (let i = 1; i < present.length; i++) {
    if ((present[i]?.index as number) <= (present[i - 1]?.index as number)) {
      return `"${present[i]?.name}" is evaluated before "${present[i - 1]?.name}"`
    }
  }
  const last = present.at(-1)?.at ?? -1
  const gap = wanted.findIndex(
    (policy, at) =>
      at < last && !existing.some((entry) => entry.name === policy.name),
  )
  return gap === -1
    ? undefined
    : `"${wanted[gap]?.name}" is missing but would be added after later policies`
}

const get = (value: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (at, key) => (at as Record<string, unknown> | undefined)?.[key],
      value,
    )

const POLICY_PATHS = [
  "name",
  "enabled",
  "action",
  "protocol",
  "index",
  "ip_version",
  "connection_state_type",
  "create_allow_respond",
  "source.zone_id",
  "source.matching_target",
  "destination.zone_id",
  "destination.matching_target",
  "destination.ips",
  "destination.port",
  "destination.port_matching_type",
  "schedule.mode",
  "connection_states",
  "match_opposite_protocol",
  "create_allow_respond",
]
const NETWORK_PATHS = [
  "purpose",
  "networkgroup",
  "vlan_enabled",
  "vlan",
  "ip_subnet",
  "dhcpd_enabled",
  "dhcpd_start",
  "dhcpd_stop",
  "dhcpd_leasetime",
  "ipv6_interface_type",
]
const ZONE_PATHS = ["name", "network_ids"]
const PROFILE_PATHS = [
  "forward",
  "native_networkconf_id",
  "tagged_vlan_mgmt",
  "isolation",
]
/**
 * Fields apply writes that a controller only shows once such an object
 * exists. They are not required up front; apply writes the rule disabled and
 * reads each back before it enables anything.
 */
const READ_BACK_FIELDS = [
  "policy.source.ips (an IP match on the SSH allows)",
  "policy.destination.web_domains (the domain list)",
]

/**
 * What the controller already holds, field by field, against what apply
 * writes. A path counts as seen when some live object carries it. The domain
 * list key only exists on a policy that matches by name, so it is reported
 * apart and checked by reading back after the write.
 */
const shapeEvidence = (
  observed: RunnerObserved,
): { missing: string[]; notes: string[] } => {
  const missing = [
    ...POLICY_PATHS.filter(
      (path) => !observed.policies.some((p) => get(p, path) !== undefined),
    ).map((path) => `policy.${path}`),
    ...NETWORK_PATHS.filter(
      (path) => !observed.networks.some((n) => get(n, path) !== undefined),
    ).map((path) => `network.${path}`),
    ...ZONE_PATHS.filter(
      (path) => !observed.zones.some((z) => get(z, path) !== undefined),
    ).map((path) => `zone.${path}`),
    ...PROFILE_PATHS.filter(
      (path) => !observed.profiles.some((p) => get(p, path) !== undefined),
    ).map((path) => `profile.${path}`),
  ]
  const notes: string[] = [
    `Not required up front, and confirmed by reading each rule back after it is written: ${READ_BACK_FIELDS.join("; ")}.`,
  ]
  if (
    !observed.policies.some(
      (policy) => policy.destination?.matching_target === "WEB",
    )
  ) {
    notes.push(
      'No existing policy matches by domain, so the key "web_domains" is not seen on this controller. Apply writes that policy disabled, reads it back and only then enables it.',
    )
  }
  return { missing, notes }
}

/**
 * Whether a policy name is one this makes. Rollback has no SSH source list, so
 * it cannot rebuild the wanted names and tests the shape of the name instead.
 */
const isOurPolicyName = (name: string): boolean =>
  ["ssh from ", "block to ", "block from "].some((prefix) =>
    name.startsWith(policyName(prefix)),
  ) ||
  [
    "dns to the gateway",
    "block private addresses",
    "https to GitHub and package sources",
  ].some((suffix) => name === policyName(suffix))

/** Names that more than one stored policy of ours carries: ownership is ambiguous. */
const duplicateNames = (policies: FirewallPolicy[]): string[] => {
  const seen = new Set<string>()
  const dup = new Set<string>()
  for (const policy of policies) {
    if (!policy.name.startsWith(RUNNER.policyPrefix)) {
      continue
    }
    if (seen.has(policy.name)) {
      dup.add(policy.name)
    }
    seen.add(policy.name)
  }
  return [...dup]
}

/** Enabled allows into or out of the zone that are not ours: they could open the network. */
const conflictingAllows = (
  policies: FirewallPolicy[],
  zoneId: string,
  ours: Set<string>,
): FirewallPolicy[] =>
  policies.filter(
    (policy) =>
      !ours.has(policy.name) &&
      policy.enabled !== false &&
      policy.action === "ALLOW" &&
      (policy.source?.zone_id === zoneId ||
        policy.destination?.zone_id === zoneId),
  )

const ancestry = (policy: FirewallPolicy, zone: FirewallZone): boolean =>
  policy.source?.zone_id === zone._id ||
  policy.destination?.zone_id === zone._id

const buildPlan = (
  observed: RunnerObserved,
  ports: RunnerPort[],
  options: { cabled: boolean; sources: SshSource[]; versionKnown: boolean },
): Plan & { notes: string[] } => {
  const steps: Step[] = []
  const checks: Check[] = []

  checks.push({
    name: `the Network application version is one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x)`,
    ok: options.versionKnown,
  })
  const shape = shapeEvidence(observed)
  checks.push({
    name: `the controller already holds objects with every field apply writes${shape.missing.length ? ` (not seen: ${shape.missing.join(", ")})` : ""}`,
    ok: shape.missing.length === 0,
  })

  const clash = observed.networks.filter(
    (network) =>
      network.name !== RUNNER.networkName &&
      (Number(network.vlan) === RUNNER.vlan ||
        (network.ip_subnet !== undefined &&
          overlaps(network.ip_subnet, RUNNER.gatewaySubnet))),
  )
  checks.push({
    name: `VLAN ${RUNNER.vlan} and ${RUNNER.gatewaySubnet} are not used by another network${
      clash.length ? ` (used by ${clash.map((n) => n.name).join(", ")})` : ""
    }`,
    ok: clash.length === 0,
  })

  const network = observed.networks.find(
    (entry) => entry.name === RUNNER.networkName,
  )
  if (!network) {
    steps.push({
      kind: "create-network",
      summary: `create network "${RUNNER.networkName}": VLAN ${RUNNER.vlan}, gateway ${RUNNER.gatewaySubnet}, DHCP ${RUNNER.dhcpStart} to ${RUNNER.dhcpStop}, no IPv6`,
    })
  } else {
    const ours = isOurNetwork(network)
    checks.push({
      name: `existing network "${RUNNER.networkName}" is ours: VLAN ${RUNNER.vlan}, ${RUNNER.gatewaySubnet} (found ${network.purpose}, VLAN ${network.vlan}, ${network.ip_subnet ?? "no subnet"})`,
      ok: ours,
    })
    const patch = ours ? networkDrift(network) : {}
    if (Object.keys(patch).length > 0) {
      steps.push({
        kind: "update-network",
        id: network._id,
        patch,
        summary: `update network "${RUNNER.networkName}": ${Object.keys(patch).join(", ")}`,
      })
    }
  }

  const zone = observed.zones.find((entry) => entry.name === RUNNER.zoneName)
  if (zone) {
    const exclusive =
      network !== undefined &&
      (zone.network_ids ?? []).length === 1 &&
      zone.network_ids?.[0] === network._id
    checks.push({
      name: `existing zone "${RUNNER.zoneName}" is ours: it holds the runner network and nothing else`,
      ok: exclusive,
    })
  } else {
    steps.push({
      kind: "create-zone",
      summary: `create firewall zone "${RUNNER.zoneName}" holding the runner network`,
    })
  }

  const profile = observed.profiles.find(
    (entry) => entry.name === RUNNER.profileName,
  )
  if (!profile) {
    steps.push({
      kind: "create-profile",
      summary: `create port profile "${RUNNER.profileName}": native "${RUNNER.networkName}", no tagged VLANs, no isolation`,
    })
  } else {
    checks.push({
      name: `existing port profile "${RUNNER.profileName}" is ours: its native network is "${RUNNER.networkName}"`,
      ok:
        network !== undefined && profile.native_networkconf_id === network._id,
    })
    if (network) {
      const wanted = managedProfileFields(network._id)
      const patch = Object.fromEntries(
        Object.entries(wanted).filter(
          ([key, value]) => profile[key as keyof UnifiPortProfile] !== value,
        ),
      )
      if (Object.keys(patch).length > 0) {
        steps.push({
          kind: "update-profile",
          id: profile._id,
          patch,
          summary: `update port profile "${RUNNER.profileName}": ${Object.keys(patch).join(", ")}`,
        })
      }
    }
  }

  const external = zoneByKey(observed.zones, "external")
  const gateway = zoneByKey(observed.zones, "gateway")
  const internal = observed.zones.find(
    (entry) =>
      entry.zone_key?.toLowerCase() === "internal" ||
      entry.name.toLowerCase() === "internal",
  )
  checks.push({
    name: "the Internal, Gateway and External zones exist",
    ok:
      external !== undefined && gateway !== undefined && internal !== undefined,
  })

  const policyChanges: string[] = []
  const prefixed = observed.policies.filter((policy) =>
    policy.name.startsWith(RUNNER.policyPrefix),
  )
  if (external && gateway && internal) {
    const wanted = desiredPolicies({
      runnersZone: zone?._id ?? "(new zone)",
      gatewayZone: gateway._id,
      externalZone: external._id,
      internalZone: internal._id,
      otherZones: observed.zones.filter(
        (entry) => entry.name !== RUNNER.zoneName,
      ),
      sources: options.sources,
    })
    const known = new Set(wanted.map((policy) => policy.name))
    const stray = prefixed.filter(
      (policy) => !known.has(policy.name) || !zone || !ancestry(policy, zone),
    )
    const duplicated = duplicateNames(prefixed)
    checks.push({
      name: `every policy named "${RUNNER.policyPrefix}..." is one of ours, tied to the runner zone and listed once${stray.length ? ` (found ${stray.map((p) => p.name).join(", ")})` : ""}${duplicated.length ? ` (twice: ${duplicated.join(", ")})` : ""}`,
      ok: stray.length === 0 && duplicated.length === 0,
    })
    const problem = zone ? orderProblem(prefixed, wanted) : undefined
    checks.push({
      name: `our policies keep the planned order${problem ? ` (${problem}; take it out with UNIFI_RUNNER=remove and apply again)` : ""}`,
      ok: problem === undefined,
    })
    for (const change of diffPolicies(zone ? prefixed : [], wanted)) {
      policyChanges.push(`${change.kind} policy "${change.policy.name}"`)
    }
    if (policyChanges.length > 0) {
      steps.push({
        kind: "ensure-policies",
        summary: `${policyChanges.length} firewall policies to write, the HTTPS allow last and only after the rest is verified`,
      })
    }
  }

  const portChecks: Check[] = []
  const portSteps: PortStep[] = []
  const portsHeld: string[] = []
  if (ports.length === 0) {
    portsHeld.push(
      "No port is listed in apps/unifi/src/runner/ports.json. Port assignment is skipped. Run `nx run unifi:runner-probe`, pick the Mac's port, then fill the file in.",
    )
  } else if (!options.cabled) {
    portsHeld.push(
      "PAUSED until the Mac is cabled: RUNNER_MAC_CABLED is not 'confirmed'. Plug the Mac into the listed port, then set RUNNER_MAC_CABLED=confirmed.",
    )
  }
  const defaultProfile = observed.profiles.find(
    (entry) => entry.name === RUNNER.defaultProfileName,
  )
  for (const target of ports) {
    const label = `the Mac (${target.switchMac} port ${target.port})`
    const config = observed.devices.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const state = observed.states.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    portChecks.push({
      name: `${label}: the switch is adopted`,
      ok: config?.adopted === true,
    })
    const portState = state?.port_table?.find(
      (entry) => entry.port_idx === target.port,
    )
    portChecks.push({
      name: `${label}: the port exists`,
      ok: portState !== undefined,
    })
    if (!config || !portState) {
      continue
    }
    portChecks.push({
      name: `${label}: the port is not an uplink`,
      ok: portState.is_uplink !== true,
    })
    portChecks.push({
      name: `${label}: link is up (${portState.speed ?? 0} Mbit/s)`,
      ok: portState.up === true,
    })
    const current = currentProfileId(config, state, target.port)
    const alreadyOurs = profile !== undefined && current === profile._id
    portChecks.push({
      name: `${label}: the port is unused (profile "${RUNNER.defaultProfileName}") or already "${RUNNER.profileName}"`,
      ok:
        current === undefined || current === defaultProfile?._id || alreadyOurs,
    })
    if (target.expectedMacs) {
      const strangerMacs = observed.clients.filter(
        (client) =>
          client.sw_mac !== undefined &&
          normalizeMac(client.sw_mac) === target.switchMac &&
          client.sw_port === target.port &&
          !target.expectedMacs?.includes(normalizeMac(client.mac)),
      )
      portChecks.push({
        name: `${label}: only the Mac is behind the port${strangerMacs.length ? ` (also ${strangerMacs.map((c) => c.mac).join(", ")})` : ""}`,
        ok: strangerMacs.length === 0,
      })
    }
    if (!alreadyOurs) {
      portSteps.push({
        kind: "assign-port",
        target,
        deviceId: config._id,
        summary: `${label}: assign profile "${RUNNER.profileName}"`,
      })
    }
  }

  return {
    steps,
    checks,
    policyChanges,
    portSteps,
    portChecks,
    portsHeld,
    notes: shape.notes,
  }
}

const failed = (checks: Check[]): Check[] => checks.filter((check) => !check.ok)

export type {
  Plan,
  PolicyChange,
  PolicyContext,
  PortStep,
  RunnerObserved,
  Step,
}
export {
  buildPlan,
  desiredNetwork,
  desiredPolicies,
  conflictingAllows,
  diffPolicies,
  duplicateNames,
  failed,
  isOurPolicyName,
  isOurNetwork,
  managedProfileFields,
  networkDrift,
  orderProblem,
  samePolicy,
  shapeEvidence,
  zoneByKey,
}
