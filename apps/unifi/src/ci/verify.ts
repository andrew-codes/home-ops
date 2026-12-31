import {
  conflictingAllows,
  orderProblem,
  samePolicy,
  type RunnerObserved,
} from "./firewall"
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
import { policyRule, type CiCheck } from "./rules"
import { CI } from "./settings"

/** Read-only PASS/FAIL checks of what the controller holds for the CI network. */
const verifyCi = (
  observed: RunnerObserved,
  sources: CiSources,
  node: NodeRef,
): CiCheck[] => {
  const checks: CiCheck[] = []
  const network = ownNetwork(observed)
  checks.push({
    rule: "CI network",
    name: `network "${CI.networkName}" is in place as planned: VLAN ${CI.vlan}, gateway ${CI.gatewaySubnet}, no DHCP, no IPv6, enabled`,
    ok:
      network !== undefined &&
      isOurNetwork(network) &&
      Object.keys(networkDrift(network)).length === 0,
  })
  checks.push({
    rule: "VLAN and subnet unused elsewhere",
    name: `no other network uses VLAN ${CI.vlan} or ${CI.gatewaySubnet}`,
    ok: vlanClashes(observed).length === 0,
  })
  const zone = ownZone(observed.zones)
  checks.push({
    rule: "CI zone",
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
        rule: policyRule(policy, observed.zones),
        name: `policy "${policy.name}" is in place as planned`,
        ok: stored !== undefined && samePolicy(stored, policy),
      })
    }
    const unclear = policyProblem(observed.policies, wanted)
    checks.push({
      rule: "each policy ours and listed once",
      name: `each policy of ours is the one it is named for, once${unclear ? ` (${unclear})` : ""}`,
      ok: unclear === undefined,
    })
    const order = orderProblem(prefixed(observed.policies), wanted)
    checks.push({
      rule: "policy order",
      name: `the policies are evaluated in the planned order${order ? ` (${order})` : ""}`,
      ok: order === undefined,
    })
    const extra = conflictingAllows(observed.policies, zone._id, wanted)
    checks.push({
      rule: "no other allow",
      name: `no other policy allows traffic into or out of "${CI.zoneName}"${extra.length ? ` (found ${extra.map((p) => p.name).join(", ")})` : ""}`,
      ok: extra.length === 0,
    })
  } else {
    checks.push({
      rule: "CI, Internal, Gateway and External zones",
      name: "the CI zone and the Internal, Gateway and External zones exist",
      ok: false,
    })
    // A check that cannot be made is listed as such, not left out.
    const skipped = (rule: string, name: string): CiCheck => ({
      rule,
      name: `${name} (not checked: a zone is missing)`,
      ok: false,
      unchecked: true,
    })
    checks.push(
      // Without the Internal, External and Gateway zones there is no list of
      // policies to name.
      ...(wanted
        ? wanted.map((policy) =>
            skipped(
              policyRule(policy, observed.zones),
              `policy "${policy.name}" is in place as planned`,
            ),
          )
        : [skipped("every policy", "every policy is in place as planned")]),
      skipped(
        "each policy ours and listed once",
        "each policy of ours is the one it is named for, once",
      ),
      skipped(
        "policy order",
        "the policies are evaluated in the planned order",
      ),
      skipped(
        "no other allow",
        `no other policy allows traffic into or out of "${CI.zoneName}"`,
      ),
    )
  }
  return [...checks, ...checkNodePort(observed, node)]
}

export { verifyCi }
