import type { FirewallPolicyBody, FirewallZone } from "@ha/unifi-client"

import type { Check } from "../ports"
import { CI } from "./settings"

/**
 * `rule` is one of rule-names.json: a name with no address, MAC or other value of the
 * router's in it, so that the isolation job may repeat it in its log.
 */
interface CiCheck extends Check {
  rule: string
  /** Not judged, as opposed to judged and failed. */
  unchecked?: boolean
}

const ZONE_KEYS = ["internal", "external", "gateway", "vpn", "hotspot", "dmz"]

// A zone made by hand has a name of the owner's choosing, so only the
// controller's own keys are repeated.
const zoneLabel = (zones: FirewallZone[], id: string | undefined): string => {
  const key = zones.find((zone) => zone._id === id)?.zone_key?.toLowerCase()
  return key && ZONE_KEYS.includes(key) ? key : "another"
}

const policyRule = (
  policy: FirewallPolicyBody,
  zones: FirewallZone[],
): string => {
  const suffix = policy.name.slice(CI.policyPrefix.length)
  if (suffix.startsWith("block to ")) {
    return `policy block to the ${zoneLabel(zones, policy.destination?.zone_id)} zone`
  }
  if (suffix.startsWith("block from ")) {
    return `policy block from the ${zoneLabel(zones, policy.source?.zone_id)} zone`
  }
  return `policy ${suffix}`
}

export type { CiCheck }
export { policyRule }
