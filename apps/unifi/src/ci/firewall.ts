import type {
  FirewallPolicy,
  FirewallPolicyBody,
  FirewallPolicyEnd,
  FirewallZone,
} from "@ha/unifi-client"

import type { Observed } from "../storage/plan"

interface RunnerObserved extends Observed {
  zones: FirewallZone[]
  policies: FirewallPolicy[]
}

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
  key: "external" | "gateway" | "internal",
): FirewallZone | undefined =>
  zones.find(
    (zone) =>
      zone.zone_key?.toLowerCase() === key || zone.name.toLowerCase() === key,
  )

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
 * A rule the router lists by itself: a default it has for a zone, or the return
 * rule it makes for an allow. That one is reported to be named after the allow,
 * and no public source shows that it carries `predefined`.
 */
const isRouters = (policy: FirewallPolicyBody): boolean =>
  policy.predefined === true ||
  (policy.connection_state_type === "RESPOND_ONLY" &&
    policy.name.endsWith(" (Return)"))

/** The policies under a name prefix, without the router's own. */
const withPrefix = (
  policies: FirewallPolicy[],
  prefix: string,
): FirewallPolicy[] =>
  policies.filter(
    (policy) => !isRouters(policy) && policy.name.startsWith(prefix),
  )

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
 * Whether two wanted policies can match the same traffic: the same source and
 * destination zone with opposite actions. Only those need an order.
 */
const contest = (a: FirewallPolicyBody, b: FirewallPolicyBody): boolean =>
  a.action !== b.action &&
  a.source?.zone_id === b.source?.zone_id &&
  a.destination?.zone_id === b.destination?.zone_id

/**
 * The controller evaluates by index and appends a new policy at the end. Ours
 * are only safe if, for every pair that can match the same zone pair, the
 * earlier one in the wanted list is evaluated first. A missing earlier policy
 * would be appended behind a later one that exists, which is refused. Pairs of
 * different zones do not compete, so a block for a zone added later is simply
 * appended.
 */
const orderProblem = (
  existing: FirewallPolicy[],
  wanted: FirewallPolicyBody[],
): string | undefined => {
  const found = (policy: FirewallPolicyBody) =>
    existing.find((entry) => entry.name === policy.name)
  for (let later = 1; later < wanted.length; later++) {
    const second = wanted[later] as FirewallPolicyBody
    const secondFound = found(second)
    if (!secondFound) {
      continue
    }
    for (let earlier = 0; earlier < later; earlier++) {
      const first = wanted[earlier] as FirewallPolicyBody
      if (!contest(first, second)) {
        continue
      }
      const firstFound = found(first)
      if (!firstFound) {
        return `"${first.name}" is missing but would be added after "${second.name}", which it must come before`
      }
      if (
        typeof firstFound.index !== "number" ||
        typeof secondFound.index !== "number"
      ) {
        return `the controller reports no order (index) for "${typeof firstFound.index !== "number" ? first.name : second.name}"`
      }
      if (firstFound.index >= secondFound.index) {
        return `"${second.name}" is evaluated before "${first.name}"`
      }
    }
  }
  return undefined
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
  "schedule.mode",
  "connection_states",
  "match_opposite_protocol",
  "match_ip_sec",
  "icmp_typename",
  "icmp_v6_typename",
  "logging",
  "create_allow_respond",
]

const NETWORK_PATHS = [
  "purpose",
  "networkgroup",
  "enabled",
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
 * exists. They are not required up front; apply reads every rule back, and only
 * the HTTPS allow waits, disabled, for that read.
 */
const READ_BACK_FIELDS = [
  "policy.source.ips and policy.destination.ips (a match on addresses)",
  "policy.destination.port and policy.destination.port_matching_type (a match on a port)",
  "policy.destination.web_domains (the domain list)",
  "policy.source.matching_target_type and policy.destination.matching_target_type (how a match on addresses or domains is given)",
]

/**
 * What the controller already holds, field by field, against what apply
 * writes. A path counts as seen when some live object carries it. The keys of
 * an address, port or domain match only exist on a policy that has one, so they
 * are not listed and are checked by reading back after the write.
 */
const shapeEvidence = (
  observed: RunnerObserved,
  /** The fields each network and port profile must show, in place of the defaults. */
  written: { network: string[]; profile: string[] } = {
    network: NETWORK_PATHS,
    profile: PROFILE_PATHS,
  },
): { missing: string[]; notes: string[] } => {
  const missing = [
    ...POLICY_PATHS.filter(
      (path) => !observed.policies.some((p) => get(p, path) !== undefined),
    ).map((path) => `policy.${path}`),
    ...written.network
      .filter(
        (path) => !observed.networks.some((n) => get(n, path) !== undefined),
      )
      .map((path) => `network.${path}`),
    ...ZONE_PATHS.filter(
      (path) => !observed.zones.some((z) => get(z, path) !== undefined),
    ).map((path) => `zone.${path}`),
    ...written.profile
      .filter(
        (path) => !observed.profiles.some((p) => get(p, path) !== undefined),
      )
      .map((path) => `profile.${path}`),
  ]
  const notes: string[] = [
    `Only confirmed by reading each rule back after it is written: ${READ_BACK_FIELDS.join("; ")}. The domain rule is written disabled and enabled after the read-back; the SSH and DNS allows are written enabled and read back before any port is touched. Which policies are ours and their order are checked before the policy batch; their order and the absence of other allows are checked on the stored list before the HTTPS rule is enabled; the port's link and assignment are read again right before the port write.`,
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
 * Enabled allows into or out of the zone that could open a connection and are
 * not among the wanted ones. The router evaluates its own after every custom
 * rule, so the blocks by zone name come first.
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

export type { RunnerObserved }
export {
  conflictingAllows,
  diffPolicies,
  listed,
  orderProblem,
  overlaps,
  policyBase,
  anyEnd,
  samePolicy,
  shapeEvidence,
  withPrefix,
  zoneByKey,
}
