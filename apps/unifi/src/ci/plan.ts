import type {
  FirewallPolicy,
  FirewallPolicyBody,
  FirewallZone,
  UnifiNetwork,
} from "@ha/unifi-client"

import type { Check } from "../ports"
import {
  anyEnd,
  diffPolicies,
  orderProblem,
  POLICY_PATHS,
  overlaps,
  policyBase,
  shapeEvidence,
  zoneByKey,
  type RunnerObserved,
} from "../runner/plan"
import { KNOWN_MAJOR_VERSIONS, PRIVATE_RANGES } from "../runner/settings"
import type { CiSources } from "./config"
import { holdsOnly, isOurNetwork } from "./ownership"
import {
  CI,
  CI_METRIC_PORTS,
  KUBERNETES_API_PORT,
  SSH_PORT,
  STORAGE_RANGE,
} from "./settings"

type Step =
  | { kind: "create-network"; summary: string }
  | {
      kind: "update-network"
      summary: string
      id: string
      patch: Partial<UnifiNetwork>
    }
  | { kind: "create-zone"; summary: string }
  | { kind: "ensure-policies"; summary: string }

interface CiPlan {
  steps: Step[]
  checks: Check[]
  /** Policies that would be created or changed, by name. */
  policyChanges: string[]
  /** Whether anything but an allow would change, which needs the network empty. */
  changesIsolation: boolean
}

const desiredNetwork = {
  name: CI.networkName,
  purpose: "corporate",
  enabled: true,
  vlan_enabled: true,
  vlan: CI.vlan,
  networkgroup: "LAN",
  ip_subnet: CI.gatewaySubnet,
  dhcpd_enabled: false,
  ipv6_interface_type: "none",
}

const MANAGED_NETWORK_KEYS = [
  "enabled",
  "vlan_enabled",
  "dhcpd_enabled",
  "ipv6_interface_type",
] as const

const networkDrift = (network: UnifiNetwork): Partial<UnifiNetwork> =>
  Object.fromEntries(
    MANAGED_NETWORK_KEYS.filter(
      (key) => network[key] !== desiredNetwork[key],
    ).map((key) => [key, desiredNetwork[key]]),
  )

const ownNetwork = (observed: RunnerObserved): UnifiNetwork | undefined =>
  observed.networks.find((entry) => entry.name === CI.networkName)

const ownZone = (zones: FirewallZone[]): FirewallZone | undefined =>
  zones.find((entry) => entry.name === CI.zoneName)

/**
 * Other networks that already use the VLAN or any of the subnet. Only the one
 * network this makes is let off: a name alone does not make one ours.
 */
const vlanClashes = (observed: RunnerObserved): UnifiNetwork[] => {
  const named = observed.networks.filter(
    (network) => network.name === CI.networkName,
  )
  const [managed] = named.length === 1 ? named.filter(isOurNetwork) : []
  return observed.networks.filter(
    (network) =>
      network !== managed &&
      (Number(network.vlan) === CI.vlan ||
        (network.ip_subnet !== undefined &&
          overlaps(network.ip_subnet, CI.gatewaySubnet))),
  )
}

/**
 * An address match or port filter is only on a policy that has one, and each of
 * ours is read back before anything is enabled.
 */
const READ_BACK_ONLY = [
  "destination.ips",
  "destination.port",
  "destination.port_matching_type",
]

/**
 * The preflight for what CI writes: the runner's, bar those, and the DHCP pool
 * and port profile fields, which nothing here sets.
 */
const ciShapeEvidence = (
  observed: RunnerObserved,
): { missing: string[]; notes: string[] } => ({
  missing: shapeEvidence(observed, {
    policy: POLICY_PATHS.filter((path) => !READ_BACK_ONLY.includes(path)),
    network: Object.keys(desiredNetwork),
    profile: [],
  }).missing,
  notes: [
    "Only confirmed by reading each rule back after it is written: the address match and port list on the allows. Every allow is written disabled and enabled after every rule reads back.",
  ],
})

/** The clients on the CI network: in practice the CI VM. */
const clientsOnNetwork = (observed: RunnerObserved) => {
  const prefix = CI.gateway.slice(0, CI.gateway.lastIndexOf(".") + 1)
  return observed.clients.filter(
    (client) =>
      client.network === CI.networkName || (client.ip ?? "").startsWith(prefix),
  )
}

interface PolicyContext {
  ciZone: string
  internalZone: string
  externalZone: string
  /** Every zone but CI's, in the controller's order. */
  otherZones: FirewallZone[]
  sources: CiSources
}

const policyName = (suffix: string): string => `${CI.policyPrefix}${suffix}`

/**
 * A match on addresses or CIDR ranges listed in the policy itself. The router
 * refuses a specific match that does not say how it is given.
 */
const listed = (ips: string[]) => ({
  matching_target: "IP",
  matching_target_type: "SPECIFIC",
  ips,
})

/**
 * The firewall policies of the CI network, in the order they must be
 * evaluated: the three allows in, private and storage addresses blocked before
 * the one allow out to the internet, then a block from CI to every other zone
 * and a block from every other zone into CI, each by name.
 */
const desiredPolicies = (context: PolicyContext): FirewallPolicyBody[] => {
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
  const onlyNew = {
    connection_state_type: "CUSTOM",
    connection_states: ["NEW", "INVALID"],
  }
  const inbound = (name: string, ips: string[], ports: number[]) => ({
    ...allow,
    name: policyName(name),
    protocol: "tcp",
    source: anyEnd(context.internalZone, listed(ips)),
    destination: anyEnd(context.ciZone, {
      port_matching_type: "SPECIFIC",
      port: ports.join(","),
    }),
  })
  const toPrivate = (name: string, ips: string[]) => ({
    ...block,
    name: policyName(name),
    protocol: "all",
    source: anyEnd(context.ciZone),
    destination: anyEnd(context.externalZone, listed(ips)),
  })
  return [
    inbound("ssh from the MacBook Pro", context.sources.macbook, [SSH_PORT]),
    inbound("kubernetes api from the MacBook Pro", context.sources.macbook, [
      KUBERNETES_API_PORT,
    ]),
    inbound("metrics from k8s-main", context.sources.k8sMain, CI_METRIC_PORTS),
    toPrivate("block private addresses", PRIVATE_RANGES),
    toPrivate("block storage", [STORAGE_RANGE]),
    {
      ...allow,
      // The router refuses a return rule towards External. Replies come back
      // through its own External rule for established connections, which the
      // blocks into CI leave to it by matching new ones only.
      create_allow_respond: false,
      name: policyName("internet"),
      protocol: "all",
      source: anyEnd(context.ciZone),
      destination: anyEnd(context.externalZone),
    },
    // IPv6 has no allow anywhere, so these cover both families.
    ...context.otherZones.map((zone) => ({
      ...block,
      // Replies to the MacBook Pro and k8s-main go back to the Internal zone.
      // Blocking only new connections keeps them working however the
      // controller orders its own return rules.
      ...(zone._id === context.internalZone ? onlyNew : {}),
      ip_version: "BOTH",
      name: policyName(`block to ${zone.name}`),
      protocol: "all",
      source: anyEnd(context.ciZone),
      destination: anyEnd(zone._id),
    })),
    ...context.otherZones.map((zone) => ({
      ...block,
      ...onlyNew,
      ip_version: "BOTH",
      name: policyName(`block from ${zone.name}`),
      protocol: "all",
      source: anyEnd(zone._id),
      destination: anyEnd(context.ciZone),
    })),
  ]
}

/**
 * The wanted policies for the zones the controller lists, or nothing when a
 * zone they need is missing. Without a CI zone yet they carry a placeholder.
 */
const wantedFor = (
  zones: FirewallZone[],
  sources: CiSources,
): FirewallPolicyBody[] | undefined => {
  const external = zoneByKey(zones, "external")
  const internal = zoneByKey(zones, "internal")
  // Gateway is blocked by name like any zone, so its absence is not a plan to
  // go on with.
  if (!external || !internal || !zoneByKey(zones, "gateway")) {
    return undefined
  }
  const ci = ownZone(zones)
  return desiredPolicies({
    ciZone: ci?._id ?? "(new zone)",
    internalZone: internal._id,
    externalZone: external._id,
    otherZones: zones.filter((zone) => zone.name !== CI.zoneName),
    sources,
  })
}

/**
 * Policies under our prefix. The controller's own are left out: it may name
 * the return rule it makes for an allow after that allow.
 */
const prefixed = (policies: FirewallPolicy[]): FirewallPolicy[] =>
  policies.filter(
    (policy) =>
      policy.predefined !== true && policy.name.startsWith(CI.policyPrefix),
  )

/** The name alone does not say a policy is one this made. */
const isOwned = (
  policy: FirewallPolicy,
  wanted: FirewallPolicyBody[],
): boolean =>
  wanted.some(
    (entry) =>
      entry.name === policy.name &&
      entry.action === policy.action &&
      entry.source?.zone_id === policy.source?.zone_id &&
      entry.destination?.zone_id === policy.destination?.zone_id,
  )

/**
 * What is wrong with the policies under our prefix, if anything: one whose
 * action or zones are not the ones it is made with, or a name listed twice.
 */
const policyProblem = (
  policies: FirewallPolicy[],
  wanted: FirewallPolicyBody[],
): string | undefined => {
  const ours = prefixed(policies)
  const unowned = ours.filter((policy) => !isOwned(policy, wanted))
  const names = ours.map((policy) => policy.name)
  const twice = names.filter((name, at) => names.indexOf(name) !== at)
  const bad = [...unowned.map((policy) => policy.name), ...twice]
  return bad.length > 0
    ? `${bad.map((name) => `"${name}"`).join(", ")} is not exactly one this made, or is listed twice, so which policies are ours is unclear`
    : undefined
}

/**
 * Enabled allows into or out of the CI zone that could open a connection and
 * are not ours. The controller's own rules are evaluated after every custom
 * one, so the named blocks come first.
 */
const conflictingAllows = (
  policies: FirewallPolicy[],
  zoneId: string,
  wanted: FirewallPolicyBody[],
): FirewallPolicy[] => {
  const ours = new Set(wanted.map((policy) => policy.name))
  return policies.filter(
    (policy) =>
      !ours.has(policy.name) &&
      policy.predefined !== true &&
      policy.connection_state_type !== "RESPOND_ONLY" &&
      policy.enabled !== false &&
      policy.action === "ALLOW" &&
      (policy.source?.zone_id === zoneId ||
        policy.destination?.zone_id === zoneId),
  )
}

const buildPlan = (
  observed: RunnerObserved,
  sources: CiSources,
  versionKnown: boolean,
): CiPlan => {
  const steps: Step[] = []
  const checks: Check[] = []

  checks.push({
    name: `the Network application version is one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x)`,
    ok: versionKnown,
  })
  const { missing } = ciShapeEvidence(observed)
  checks.push({
    name: `the controller shows the fields this preflight lists on existing objects${missing.length ? ` (not seen: ${missing.join(", ")})` : ""}`,
    ok: missing.length === 0,
  })
  const clash = vlanClashes(observed)
  checks.push({
    name: `VLAN ${CI.vlan} and ${CI.gatewaySubnet} are not used by another network${
      clash.length ? ` (used by ${clash.map((n) => n.name).join(", ")})` : ""
    }`,
    ok: clash.length === 0,
  })

  const network = ownNetwork(observed)
  if (!network) {
    steps.push({
      kind: "create-network",
      summary: `create network "${CI.networkName}": VLAN ${CI.vlan}, gateway ${CI.gatewaySubnet}, no DHCP, no IPv6`,
    })
  } else {
    const ours = isOurNetwork(network)
    checks.push({
      name: `existing network "${CI.networkName}" is ours: VLAN ${CI.vlan}, ${CI.gatewaySubnet} (found ${network.purpose}, VLAN ${network.vlan}, ${network.ip_subnet ?? "no subnet"})`,
      ok: ours,
    })
    const patch = ours ? networkDrift(network) : {}
    if (Object.keys(patch).length > 0) {
      steps.push({
        kind: "update-network",
        id: network._id,
        patch,
        summary: `update network "${CI.networkName}": ${Object.keys(patch).join(", ")}`,
      })
    }
  }

  const zone = ownZone(observed.zones)
  if (zone) {
    const empty =
      (zone.network_ids ?? []).length === 0
        ? " (it holds no network: if a rollback left it, delete it in the UniFi console and apply again)"
        : ""
    checks.push({
      name: `existing zone "${CI.zoneName}" is ours: it holds the CI network and nothing else${empty}`,
      ok: network !== undefined && holdsOnly(zone, network),
    })
  } else {
    steps.push({
      kind: "create-zone",
      summary: `create firewall zone "${CI.zoneName}" holding the CI network`,
    })
  }

  const wanted = wantedFor(observed.zones, sources)
  checks.push({
    name: "the Internal, Gateway and External zones exist",
    ok: wanted !== undefined,
  })
  const policyChanges: string[] = []
  let changesIsolation = steps.length > 0
  if (wanted) {
    const unclear = policyProblem(observed.policies, wanted)
    checks.push({
      name: `every policy named "${CI.policyPrefix}..." is one of ours and listed once${unclear ? ` (${unclear})` : ""}`,
      ok: unclear === undefined,
    })
    const ours = prefixed(observed.policies)
    const order = zone ? orderProblem(ours, wanted) : undefined
    checks.push({
      name: `our policies keep the planned order${order ? ` (${order}; take it out with UNIFI_CI=remove and apply again)` : ""}`,
      ok: order === undefined,
    })
    for (const change of diffPolicies(zone ? ours : [], wanted)) {
      policyChanges.push(`${change.kind} policy "${change.policy.name}"`)
      changesIsolation ||= change.policy.action !== "ALLOW"
    }
    if (policyChanges.length > 0) {
      steps.push({
        kind: "ensure-policies",
        summary: `${policyChanges.length} firewall policies to write, every allow disabled until all of them read back`,
      })
    }
  }

  return { steps, checks, policyChanges, changesIsolation }
}

export type { CiPlan, PolicyContext, Step }
export {
  buildPlan,
  ciShapeEvidence,
  clientsOnNetwork,
  conflictingAllows,
  isOwned,
  desiredNetwork,
  desiredPolicies,
  holdsOnly,
  isOurNetwork,
  networkDrift,
  ownNetwork,
  ownZone,
  policyProblem,
  prefixed,
  vlanClashes,
  wantedFor,
}
