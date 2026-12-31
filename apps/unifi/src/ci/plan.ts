import type {
  FirewallPolicy,
  FirewallPolicyBody,
  FirewallZone,
  UnifiNetwork,
} from "@ha/unifi-client"

import {
  anyEnd,
  diffPolicies,
  listed,
  orderProblem,
  overlaps,
  policyBase,
  shapeEvidence,
  withPrefix,
  zoneByKey,
  type RunnerObserved,
} from "./firewall"
import type { CiSources } from "./config"
import { holdsOnly, isOurNetwork } from "./ownership"
import {
  CI,
  CI_METRIC_PORTS,
  KNOWN_MAJOR_VERSIONS,
  KUBERNETES_API_PORT,
  PRIVATE_RANGES,
  SSH_PORT,
  STORAGE_RANGE,
} from "./settings"
import type { CiCheck } from "./rules"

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
  checks: CiCheck[]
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
 * The preflight for what CI writes: the shared checks of the controller's
 * network and firewall fields, bar the DHCP pool and port profile fields, which
 * nothing here sets.
 */
const ciShapeEvidence = (
  observed: RunnerObserved,
): { missing: string[]; notes: string[] } => ({
  missing: shapeEvidence(observed, Object.keys(desiredNetwork)),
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

const prefixed = (policies: FirewallPolicy[]): FirewallPolicy[] =>
  withPrefix(policies, CI.policyPrefix)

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

const buildPlan = (
  observed: RunnerObserved,
  sources: CiSources,
  versionKnown: boolean,
): CiPlan => {
  const steps: Step[] = []
  const checks: CiCheck[] = []

  checks.push({
    rule: "network application version",
    name: `the Network application version is one this was written for (${KNOWN_MAJOR_VERSIONS.join(", ")}x)`,
    ok: versionKnown,
  })
  const { missing } = ciShapeEvidence(observed)
  checks.push({
    rule: "fields the controller shows",
    name: `the controller shows the fields this preflight lists on existing objects${missing.length ? ` (not seen: ${missing.join(", ")})` : ""}`,
    ok: missing.length === 0,
  })
  const clash = vlanClashes(observed)
  checks.push({
    rule: "VLAN and subnet unused elsewhere",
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
      rule: "CI network",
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
      rule: "CI zone",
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
    rule: "CI, Internal, Gateway and External zones",
    name: "the Internal, Gateway and External zones exist",
    ok: wanted !== undefined,
  })
  const policyChanges: string[] = []
  let changesIsolation = steps.length > 0
  if (wanted) {
    const unclear = policyProblem(observed.policies, wanted)
    checks.push({
      rule: "each policy ours and listed once",
      name: `every policy named "${CI.policyPrefix}..." is one of ours and listed once${unclear ? ` (${unclear})` : ""}`,
      ok: unclear === undefined,
    })
    const ours = prefixed(observed.policies)
    const order = zone ? orderProblem(ours, wanted) : undefined
    checks.push({
      rule: "policy order",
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
