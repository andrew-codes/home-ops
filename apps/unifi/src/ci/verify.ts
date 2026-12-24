import type { Check } from "../ports"
import {
  conflictingAllows,
  orderProblem,
  samePolicy,
  type RunnerObserved,
} from "../runner/plan"
import type { CiSources, NodeRef } from "./config"
import { checkNodePort } from "./nodePort"
import {
  holdsOnly,
  isOurNetwork,
  networkDrift,
  ownNetwork,
  ownZone,
  policyProblem,
  prefixed,
  vlanClashes,
  wantedFor,
} from "./plan"
import { CI } from "./settings"

/** Read-only PASS/FAIL checks of what the controller holds for the CI network. */
const verifyCi = (
  observed: RunnerObserved,
  sources: CiSources,
  node: NodeRef,
): Check[] => {
  const checks: Check[] = []
  const network = ownNetwork(observed)
  checks.push({
    name: `network "${CI.networkName}" is in place as planned: VLAN ${CI.vlan}, gateway ${CI.gatewaySubnet}, no DHCP, no IPv6, enabled`,
    ok:
      network !== undefined &&
      isOurNetwork(network) &&
      Object.keys(networkDrift(network)).length === 0,
  })
  checks.push({
    name: `no other network uses VLAN ${CI.vlan} or ${CI.gatewaySubnet}`,
    ok: vlanClashes(observed).length === 0,
  })
  const zone = ownZone(observed.zones)
  checks.push({
    name: `zone "${CI.zoneName}" holds the CI network and nothing else`,
    ok: zone !== undefined && network !== undefined && holdsOnly(zone, network),
  })

  const wanted = wantedFor(observed.zones, sources)
  if (zone && wanted) {
    for (const policy of wanted) {
      const stored = observed.policies.find(
        (entry) => entry.name === policy.name,
      )
      checks.push({
        name: `policy "${policy.name}" is in place as planned`,
        ok: stored !== undefined && samePolicy(stored, policy),
      })
    }
    const unclear = policyProblem(observed.policies, wanted)
    checks.push({
      name: `each policy of ours is the one it is named for, once${unclear ? ` (${unclear})` : ""}`,
      ok: unclear === undefined,
    })
    const order = orderProblem(prefixed(observed.policies), wanted)
    checks.push({
      name: `the policies are evaluated in the planned order${order ? ` (${order})` : ""}`,
      ok: order === undefined,
    })
    const extra = conflictingAllows(observed.policies, zone._id, wanted)
    checks.push({
      name: `no other policy allows traffic into or out of "${CI.zoneName}"${extra.length ? ` (found ${extra.map((p) => p.name).join(", ")})` : ""}`,
      ok: extra.length === 0,
    })
  } else {
    checks.push({
      name: "the CI zone and the Internal, Gateway and External zones exist",
      ok: false,
    })
  }
  return [...checks, ...checkNodePort(observed, node)]
}

export { verifyCi }
