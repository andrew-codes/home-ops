import type {
  FirewallPolicy,
  FirewallPolicyBody,
  UnifiSession,
} from "@ha/unifi-client"
import {
  createFirewallPolicy,
  createFirewallZone,
  createNetwork,
  deleteFirewallPolicy,
  deleteFirewallZone,
  deleteNetwork,
  listFirewallPolicies,
  listFirewallZones,
  listNetworks,
  updateFirewallPolicy,
  updateNetwork,
} from "@ha/unifi-client"

import { StopError, observeRunner as observe } from "../runner/apply"
import { diffPolicies, orderProblem, samePolicy } from "../runner/plan"
import type { CiSources } from "./config"
import type { CiPlan } from "./plan"
import {
  clientsOnNetwork,
  conflictingAllows,
  desiredNetwork,
  holdsOnly,
  isOurNetwork,
  ownNetwork,
  ownZone,
  policyProblem,
  prefixed,
  wantedFor,
} from "./plan"
import { CI } from "./settings"

const ATTACHED = `REFUSED: a device is on the CI network, and this run would change more than what is allowed in or out. Shut the CI VM down, wait until the controller no longer lists it, and apply again. Nothing was written.`

const isAllow = (policy: FirewallPolicyBody): boolean =>
  policy.action === "ALLOW"

const staged = (policy: FirewallPolicyBody): FirewallPolicyBody =>
  isAllow(policy) ? { ...policy, enabled: false } : policy

/** As planned, and said to be in that state: an omitted `enabled` is not "off". */
const storedAs = (
  found: FirewallPolicy | undefined,
  wanted: FirewallPolicyBody,
): boolean =>
  found !== undefined &&
  found.enabled === wanted.enabled &&
  samePolicy(found, wanted)

/**
 * Switches every allow of ours off and reads them back. Returns what the
 * controller still does not show as off, so a stop can say so.
 */
const disableAllows = async (session: UnifiSession): Promise<string[]> => {
  const open = async () =>
    prefixed(await listFirewallPolicies(session)).filter(
      (policy) => isAllow(policy) && policy.enabled !== false,
    )
  for (const policy of await open()) {
    await updateFirewallPolicy(session, policy._id, {
      ...policy,
      enabled: false,
    }).catch(() => undefined)
  }
  return (await open()).map((policy) => policy.name)
}

/** Stops the run with every allow off, or with the ones that may still be on. */
const stopClosed = async (
  session: UnifiSession,
  lines: string[],
  reason: string,
): Promise<never> => {
  const state = await disableAllows(session).then(
    (open) =>
      open.length === 0
        ? "Every CI allow reads back disabled."
        : `THESE MAY STILL BE ENABLED, check them in the UniFi console: ${open.join(", ")}.`,
    () =>
      "Whether any CI allow is enabled could not be read; check the UniFi console.",
  )
  throw new StopError(
    [
      ...lines,
      `STOP: ${reason} ${state} Run nx run unifi:ci-plan to see where it stands.`,
    ].join("\n"),
  )
}

/**
 * Writes the policies with every allow disabled, reads all of them back, and
 * only then enables the allows one at a time, reading each back. Any failure
 * leaves the allows off.
 */
const ensurePolicies = async (
  session: UnifiSession,
  sources: CiSources,
  lines: string[],
): Promise<void> => {
  const zones = await listFirewallZones(session)
  const zone = ownZone(zones)
  const wanted = wantedFor(zones, sources)
  if (!zone || !wanted) {
    throw new Error(
      "The CI, Internal, Gateway and External zones are needed before the policies.",
    )
  }
  const ours = prefixed(await listFirewallPolicies(session))
  const problem =
    policyProblem(ours, wanted) ?? orderProblem(ours, wanted) ?? undefined
  if (problem) {
    throw new StopError(
      `REFUSED: ${problem}. No policy was written. Fix or remove it in the UniFi console, or take the policies out with UNIFI_CI=remove, and apply again.`,
    )
  }

  try {
    const open = await disableAllows(session)
    if (open.length > 0) {
      throw new Error(`could not disable ${open.join(", ")}`)
    }
    const current = prefixed(await listFirewallPolicies(session))
    for (const change of diffPolicies(current, wanted.map(staged))) {
      if (change.kind === "create") {
        await createFirewallPolicy(session, change.policy)
      } else {
        await updateFirewallPolicy(session, change.id, change.policy)
      }
      lines.push(`done: ${change.kind} policy "${change.policy.name}"`)
    }
  } catch (error) {
    return stopClosed(
      session,
      lines,
      `writing the policies failed: ${(error as Error).message}.`,
    )
  }

  /** What stands between this list and an allow being safe to enable. */
  const unsafe = (
    stored: FirewallPolicy[],
    enabled: Set<string>,
  ): string | undefined => {
    const wrong = wanted.filter(
      (policy) =>
        !storedAs(
          stored.find((entry) => entry.name === policy.name),
          enabled.has(policy.name) ? policy : staged(policy),
        ),
    )
    if (wrong.length > 0) {
      return `${wrong.map((policy) => `"${policy.name}"`).join(", ")} did not read back as written.`
    }
    const unclear =
      policyProblem(stored, wanted) ?? orderProblem(prefixed(stored), wanted)
    if (unclear) {
      return `${unclear}.`
    }
    const extra = conflictingAllows(stored, zone._id, wanted)
    return extra.length > 0
      ? `another policy allows traffic into or out of the CI zone: ${extra.map((p) => p.name).join(", ")}.`
      : undefined
  }

  const enabled = new Set<string>()
  try {
    let stored = await listFirewallPolicies(session)
    let reason = unsafe(stored, enabled)
    if (reason) {
      return await stopClosed(session, lines, reason)
    }
    for (const policy of wanted.filter(isAllow)) {
      const found = stored.find(
        (entry) => entry.name === policy.name,
      ) as FirewallPolicy
      await updateFirewallPolicy(session, found._id, {
        ...found,
        enabled: true,
      })
      enabled.add(policy.name)
      stored = await listFirewallPolicies(session)
      reason = unsafe(stored, enabled)
      if (reason) {
        return await stopClosed(session, lines, reason)
      }
      lines.push(`done: enabled policy "${policy.name}"`)
    }
  } catch (error) {
    if (error instanceof StopError) {
      throw error
    }
    return stopClosed(
      session,
      lines,
      `the result could not be confirmed: ${(error as Error).message}.`,
    )
  }
}

/** Creates the network and its zone, then the policies. Touches no switch port. */
const applyPlan = async (
  session: UnifiSession,
  plan: CiPlan,
  sources: CiSources,
): Promise<string[]> => {
  const lines: string[] = []
  const observed = await observe(session)
  if (plan.changesIsolation && clientsOnNetwork(observed).length > 0) {
    throw new StopError(ATTACHED)
  }
  let networkId = ownNetwork(observed)?._id

  for (const step of plan.steps) {
    switch (step.kind) {
      case "create-network":
        networkId = (await createNetwork(session, desiredNetwork))._id
        break
      case "update-network":
        await updateNetwork(session, step.id, step.patch)
        break
      case "create-zone":
        if (!networkId) {
          throw new Error(
            "The CI network has no id, so its zone cannot hold it.",
          )
        }
        await createFirewallZone(session, {
          name: CI.zoneName,
          network_ids: [networkId],
        })
        break
      case "ensure-policies":
        await ensurePolicies(session, sources, lines)
        continue
    }
    lines.push(`done: ${step.summary}`)
  }
  return lines
}

/**
 * Takes the CI network out: the allows first, then the blocks, the network and
 * the zone. It waits until nothing is on the network, and keeps everything
 * when someone else's policy refers to the zone.
 */
const removeCi = async (session: UnifiSession): Promise<string[]> => {
  const lines: string[] = []
  const observed = await observe(session)
  const found = ownNetwork(observed)
  const network = found && isOurNetwork(found) ? found : undefined
  if (found && !network) {
    lines.push(
      `KEPT: network "${CI.networkName}" is not the one this made (VLAN ${found.vlan}, ${found.ip_subnet ?? "no subnet"})`,
    )
  }
  if (network && clientsOnNetwork(observed).length > 0) {
    throw new StopError(
      "REFUSED: a device is on the CI network. Shut the CI VM down and run this again. Nothing was changed.",
    )
  }
  const zone = ownZone(observed.zones)
  const zoneOurs =
    zone !== undefined && network !== undefined && holdsOnly(zone, network)
  if (zone && !zoneOurs) {
    lines.push(`KEPT: zone "${CI.zoneName}" is not the one this made`)
  }

  if (zone && zoneOurs) {
    // Names, actions and zones decide ownership, so no address is needed here.
    const wanted = wantedFor(observed.zones, { macbook: [], k8sMain: [] }) ?? []
    const unclear = policyProblem(observed.policies, wanted)
    const dependents = observed.policies.filter(
      (policy) =>
        !policy.name.startsWith(CI.policyPrefix) &&
        policy.predefined !== true &&
        (policy.source?.zone_id === zone._id ||
          policy.destination?.zone_id === zone._id),
    )
    if (unclear || dependents.length > 0) {
      lines.push(
        `KEPT: the firewall policies, the zone and the network, because ${
          unclear ??
          `${dependents.map((p) => `"${p.name}"`).join(", ")} refers to the zone`
        }`,
      )
      return lines
    }
    const policies = prefixed(observed.policies)
    for (const policy of [
      ...policies.filter(isAllow),
      ...policies.filter((entry) => !isAllow(entry)),
    ]) {
      await deleteFirewallPolicy(session, policy._id)
      lines.push(`done: deleted policy "${policy.name}"`)
    }
  }
  if (network) {
    await deleteNetwork(session, network._id)
    lines.push(`done: deleted network "${CI.networkName}"`)
  }
  if (zone && zoneOurs) {
    const stillThere = (await listNetworks(session)).some(
      (entry) => entry._id === network?._id,
    )
    if (stillThere) {
      lines.push(`KEPT: zone "${CI.zoneName}" still holds the CI network`)
    } else {
      await deleteFirewallZone(session, zone._id)
      lines.push(`done: deleted zone "${CI.zoneName}"`)
    }
  }
  if (lines.length === 0) {
    lines.push("Nothing to remove.")
  }
  return lines
}

export { applyPlan, removeCi }
