type Row = Record<string, any>

/**
 * Whether the return rule the router makes for an allow carries the mark its
 * other rules have. Ubiquiti calls that rule built-in, which suggests it does,
 * but no public capture shows one.
 */
type ReturnRules = "marked" | "unmarked"

const OWN = {
  enabled: true,
  protocol: "all",
  ip_version: "BOTH",
  connection_state_type: "ALL",
  connection_states: [],
  create_allow_respond: false,
  logging: false,
  match_ip_sec: false,
  match_opposite_protocol: false,
  icmp_typename: "ANY",
  icmp_v6_typename: "ANY",
  schedule: { mode: "ALWAYS" },
  predefined: true,
}

const REPLIES = {
  name: "Allow Return Traffic",
  action: "ALLOW",
  connection_state_type: "RESPOND_ONLY",
}
const INVALID = {
  name: "Block Invalid Traffic",
  action: "BLOCK",
  connection_state_type: "CUSTOM",
  connection_states: ["INVALID"],
}
const ALL = { name: "Allow All Traffic", action: "ALLOW" }
const NOTHING = { name: "Block All Traffic", action: "BLOCK" }

/** The rules of one zone pair, as Ubiquiti's zone-based firewall page lists them. */
const defaults = (from: Row, to: Row): Row[] => {
  if (from.zone_key === "external") {
    return [REPLIES, INVALID, NOTHING]
  }
  if (from.zone_key === "gateway" || to.zone_key === "gateway") {
    return [ALL]
  }
  if (to.zone_key === "external") {
    return [INVALID, ALL]
  }
  return from._id === to._id || (from.zone_key && to.zone_key)
    ? [ALL]
    : [NOTHING]
}

/**
 * The rules the router lists by itself beside the stored ones: its defaults for
 * every zone pair, and a return rule for each allow that asks for one, named
 * after that allow. Their index puts them after every custom rule, which is the
 * order Ubiquiti documents. Built from what is stored, so they come and go with
 * the zone or the allow they belong to.
 */
const routerRules = (
  zones: Row[],
  policies: Row[],
  returnRules: ReturnRules = "marked",
): Row[] => {
  const returns = policies
    .filter(
      (policy) =>
        policy.action === "ALLOW" && policy.create_allow_respond === true,
    )
    .map((policy) => ({
      ...OWN,
      ...REPLIES,
      _id: `return-${policy._id}`,
      name: `${policy.name} (Return)`,
      enabled: policy.enabled,
      ...(returnRules === "unmarked" ? { predefined: false } : {}),
      source: { zone_id: policy.destination.zone_id, matching_target: "ANY" },
      destination: { zone_id: policy.source.zone_id, matching_target: "ANY" },
    }))
  const own = zones.flatMap((from) =>
    zones.flatMap((to) =>
      defaults(from, to).map((rule, at) => ({
        ...OWN,
        ...rule,
        _id: `own-${from._id}-${to._id}-${at}`,
        source: { zone_id: from._id, matching_target: "ANY" },
        destination: { zone_id: to._id, matching_target: "ANY" },
      })),
    ),
  )
  return [...returns, ...own].map((rule, at) => ({
    ...rule,
    index: 30000 + at,
  }))
}

export type { ReturnRules }
export { routerRules }
