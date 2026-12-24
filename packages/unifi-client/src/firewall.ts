import type { UnifiSession } from "./session"

// The zone-based firewall lives in the v2 API the Network UI itself uses, not
// in the legacy `rest/` family. It answers plain arrays, with no `data`
// envelope. Only the fields callers read are typed; everything else is kept.
const v2 = "/proxy/network/v2/api/site/default"

interface FirewallZone {
  _id: string
  name: string
  network_ids?: string[]
  zone_key?: string
  [key: string]: unknown
}

interface FirewallPolicyEnd {
  zone_id?: string
  matching_target?: string
  /** How a match other than ANY is given: listed here, or by a group. */
  matching_target_type?: string
  ips?: string[]
  web_domains?: string[]
  port?: string
  port_matching_type?: string
  [key: string]: unknown
}

interface FirewallPolicyBody {
  name: string
  enabled?: boolean
  action?: string
  protocol?: string
  index?: number
  predefined?: boolean
  source?: FirewallPolicyEnd
  destination?: FirewallPolicyEnd
  [key: string]: unknown
}

interface FirewallPolicy extends FirewallPolicyBody {
  _id: string
}

const listFirewallZones = (session: UnifiSession): Promise<FirewallZone[]> =>
  session.get<FirewallZone[]>(`${v2}/firewall/zone`)

const createFirewallZone = (
  session: UnifiSession,
  zone: Omit<FirewallZone, "_id">,
): Promise<FirewallZone> =>
  session.post<FirewallZone>(`${v2}/firewall/zone`, zone)

const updateFirewallZone = async (
  session: UnifiSession,
  id: string,
  zone: Partial<FirewallZone>,
): Promise<void> => {
  await session.put(`${v2}/firewall/zone/${id}`, zone)
}

const deleteFirewallZone = async (
  session: UnifiSession,
  id: string,
): Promise<void> => {
  await session.delete(`${v2}/firewall/zone/${id}`)
}

const listFirewallPolicies = (
  session: UnifiSession,
): Promise<FirewallPolicy[]> =>
  session.get<FirewallPolicy[]>(`${v2}/firewall-policies`)

const createFirewallPolicy = (
  session: UnifiSession,
  policy: FirewallPolicyBody,
): Promise<FirewallPolicy> =>
  session.post<FirewallPolicy>(`${v2}/firewall-policies`, policy)

const updateFirewallPolicy = async (
  session: UnifiSession,
  id: string,
  policy: Partial<FirewallPolicy>,
): Promise<void> => {
  await session.put(`${v2}/firewall-policies/${id}`, policy)
}

const deleteFirewallPolicy = async (
  session: UnifiSession,
  id: string,
): Promise<void> => {
  await session.delete(`${v2}/firewall-policies/${id}`)
}

export type {
  FirewallPolicy,
  FirewallPolicyBody,
  FirewallPolicyEnd,
  FirewallZone,
}
export {
  createFirewallPolicy,
  createFirewallZone,
  deleteFirewallPolicy,
  deleteFirewallZone,
  listFirewallPolicies,
  listFirewallZones,
  updateFirewallPolicy,
  updateFirewallZone,
}
