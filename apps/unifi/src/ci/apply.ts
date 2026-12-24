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
import {
  diffPolicies,
  orderProblem,
  samePolicy,
  type RunnerObserved,
} from "../runner/plan"
import type { CiSources, NodeRef } from "./config"
import { checkNodePort } from "./nodePort"
import { holdsOnly, isOurNetwork } from "./ownership"
import {
  buildPlan,
  clientsOnNetwork,
  conflictingAllows,
  desiredNetwork,
  isOwned,
  networkDrift,
  ownNetwork,
  ownZone,
  policyProblem,
  prefixed,
  vlanClashes,
  wantedFor,
} from "./plan"
import { CI } from "./settings"

const ATTACHED = `REFUSED: a device is on the CI network, and this run would change more than what is allowed in or out. Shut the CI VM down, wait until the controller no longer lists it, and apply again.`

const LEFT_ZONE =
  "If it is the zone this made, delete it in the UniFi console; apply can then make it again."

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

type Known = {
  wanted: FirewallPolicyBody[]
  /** Ids this run wrote, which are its own however they then read back. */
  written: Set<string>
  /**
   * The allows of ours as last seen, so they can still be switched off when the
   * list cannot be read.
   */
  allows: Map<string, FirewallPolicy>
}

/**
 * Takes a full read of the policies and returns the allows this may write to,
 * which replace the cached ones: a rule renamed since must not be written back.
 */
const remember = (
  known: Known,
  policies: FirewallPolicy[],
): FirewallPolicy[] => {
  const named = prefixed(policies)
  const mine = named.filter(
    (policy) =>
      isAllow(policy) &&
      (known.written.has(policy._id) ||
        // Of two rows under one name, neither can be told to be ours.
        (isOwned(policy, known.wanted) &&
          named.filter((other) => other.name === policy.name).length === 1)),
  )
  known.allows = new Map(mine.map((policy) => [policy._id, policy]))
  return mine
}

/** The allows the controller does not show as off. */
const openAllows = async (
  session: UnifiSession,
  known: Known,
): Promise<FirewallPolicy[]> =>
  remember(known, await listFirewallPolicies(session)).filter(
    (policy) => policy.enabled !== false,
  )

/**
 * Switches every allow of ours off and reads them back. Returns what the
 * controller still does not show as off, so a stop can say so.
 */
const disableAllows = async (
  session: UnifiSession,
  known: Known,
): Promise<string[]> => {
  const open = await openAllows(session, known).catch(() => [
    ...known.allows.values(),
  ])
  for (const policy of open) {
    await updateFirewallPolicy(session, policy._id, {
      ...policy,
      enabled: false,
    }).catch(() => undefined)
  }
  return (await openAllows(session, known)).map((policy) => policy.name)
}

/** Throws unless the controller then says the network is off. */
const switchOff = async (session: UnifiSession, id: string): Promise<void> => {
  await updateNetwork(session, id, { enabled: false })
  const stored = (await listNetworks(session)).find((entry) => entry._id === id)
  if (stored?.enabled !== false) {
    throw new Error(
      `network "${CI.networkName}" did not read back switched off.`,
    )
  }
}

/**
 * The zones and names the policies are made of, sorted because the controller
 * may list the same zones in another order.
 */
const shape = (policies: FirewallPolicyBody[]): string =>
  policies
    .map((p) =>
      JSON.stringify([p.name, p.source?.zone_id, p.destination?.zone_id]),
    )
    .sort()
    .join()

/** Stops the run with every allow off, or with the ones that may still be on. */
const stopClosed = async (
  session: UnifiSession,
  known: Known,
  lines: string[],
  reason: string,
  /** The network this run switched off to write its rules. */
  offNetwork?: string,
): Promise<never> => {
  const allows = await disableAllows(session, known).then(
    (open) =>
      open.length === 0
        ? "Every allow this setup owns reads back disabled."
        : `THESE MAY STILL BE ENABLED, check them in the UniFi console: ${open.join(", ")}.`,
    () =>
      `Whether any CI allow is enabled could not be read. Check these in the UniFi console: ${[...known.allows.values()].map((policy) => policy.name).join(", ") || "every CI policy"}.`,
  )
  const network =
    offNetwork === undefined
      ? ""
      : await switchOff(session, offNetwork).then(
          () => ` Network "${CI.networkName}" reads back switched off.`,
          () =>
            ` Network "${CI.networkName}" MAY STILL BE ON with rules missing; check it in the UniFi console.`,
        )
  throw new StopError(
    [
      ...lines,
      `STOP: ${reason} ${allows}${network} Run yarn nx run unifi:ci-plan to see where it stands.`,
    ].join("\n"),
  )
}

/** What in a read of the controller stands against an allow being on. */
const unsafe = (
  observed: RunnerObserved,
  sources: CiSources,
  wanted: FirewallPolicyBody[],
  enabled: Set<string>,
  networkOn: boolean | undefined,
): string | undefined => {
  const network = ownNetwork(observed)
  if (
    !network ||
    !isOurNetwork(network) ||
    Object.keys(networkDrift(network)).some((key) => key !== "enabled") ||
    (networkOn !== undefined && network.enabled !== networkOn)
  ) {
    return `network "${CI.networkName}" did not read back as written.`
  }
  if (vlanClashes(observed).length > 0) {
    return `another network uses VLAN ${CI.vlan} or ${CI.gatewaySubnet}.`
  }
  const zone = ownZone(observed.zones)
  if (!zone || !holdsOnly(zone, network)) {
    return `zone "${CI.zoneName}" does not read back as holding the CI network and nothing else.`
  }
  // A zone added since the write has neither of its blocks.
  if (shape(wantedFor(observed.zones, sources) ?? []) !== shape(wanted)) {
    return "the firewall zones changed while the policies were being written."
  }
  const wrong = wanted.filter(
    (policy) =>
      !storedAs(
        observed.policies.find((entry) => entry.name === policy.name),
        enabled.has(policy.name) ? policy : staged(policy),
      ),
  )
  if (wrong.length > 0) {
    return `${wrong.map((policy) => `"${policy.name}"`).join(", ")} did not read back as written.`
  }
  const unclear =
    policyProblem(observed.policies, wanted) ??
    orderProblem(prefixed(observed.policies), wanted)
  if (unclear) {
    return `${unclear}.`
  }
  const extra = conflictingAllows(observed.policies, zone._id, wanted)
  return extra.length > 0
    ? `another policy allows traffic into or out of the CI zone: ${extra.map((p) => p.name).join(", ")}.`
    : undefined
}

/**
 * Writes the policies with every allow disabled and checks each stays so, reads
 * everything back, switches the network on, and only then enables the allows
 * one at a time, reading back after each. A failure tries to switch every allow
 * off, and the stop says which could not be confirmed off.
 * Returns the last read, which is the one the result was confirmed on.
 */
const ensurePolicies = async (
  session: UnifiSession,
  sources: CiSources,
  lines: string[],
): Promise<RunnerObserved> => {
  const before = await observe(session)
  const wanted = wantedFor(before.zones, sources)
  if (!ownZone(before.zones) || !wanted) {
    throw new Error(
      "The CI, Internal, Gateway and External zones are needed before the policies.",
    )
  }
  const ours = prefixed(before.policies)
  const problem =
    policyProblem(ours, wanted) ?? orderProblem(ours, wanted) ?? undefined
  if (problem) {
    throw new StopError(
      `REFUSED: ${problem}. No policy was written. Fix or remove it in the UniFi console, or take the policies out with UNIFI_CI=remove, and apply again.`,
    )
  }
  // Judged on what is about to be written, not on the plan made before it.
  const network = ownNetwork(before)
  if (!network) {
    throw new Error("The CI network is needed before the policies.")
  }
  const isolating =
    network.enabled !== true ||
    diffPolicies(ours, wanted).some((change) => !isAllow(change.policy))
  if (isolating && clientsOnNetwork(before).length > 0) {
    throw new StopError(`${ATTACHED} No policy was written.`)
  }

  const known: Known = { wanted, written: new Set(), allows: new Map() }
  remember(known, before.policies)
  const enabled = new Set<string>()
  const confirm = async (
    networkOn: boolean | undefined,
  ): Promise<RunnerObserved> => {
    const observed = await observe(session)
    remember(known, observed.policies)
    const reason = unsafe(observed, sources, wanted, enabled, networkOn)
    if (reason) {
      throw new Error(reason)
    }
    return observed
  }

  try {
    // A block is only missing while the network is off, so an allow the
    // controller stores enabled has nothing to reach.
    if (isolating) {
      await switchOff(session, network._id)
    }
    const open = await disableAllows(session, known)
    if (open.length > 0) {
      throw new Error(`could not disable ${open.join(", ")}.`)
    }
    const listed = await listFirewallPolicies(session)
    remember(known, listed)
    const current = prefixed(listed)
    // The diff matches by name, and a rule may have appeared since the check.
    const foreign = policyProblem(current, wanted)
    if (foreign) {
      throw new Error(`${foreign}.`)
    }
    const changes = diffPolicies(current, wanted.map(staged))
    // This read is later than the one that found only allows to repair, and a
    // block is written only with the network off and no device on it.
    if (!isolating && changes.some((change) => !isAllow(change.policy))) {
      throw new Error("a block changed while apply was writing.")
    }
    for (const change of changes) {
      if (change.kind === "create") {
        const created = await createFirewallPolicy(session, change.policy)
        known.written.add(created._id)
        if (isAllow(created)) {
          known.allows.set(created._id, created)
        }
      } else {
        known.written.add(change.id)
        await updateFirewallPolicy(session, change.id, change.policy)
      }
      lines.push(`done: ${change.kind} policy "${change.policy.name}"`)
      // Before the next write: the blocks that would hold an allow in may
      // not be there yet.
      if (isAllow(change.policy)) {
        const on = await openAllows(session, known)
        if (on.length > 0) {
          throw new Error(
            `${on.map((policy) => `"${policy.name}"`).join(", ")} was not stored switched off.`,
          )
        }
      }
    }

    let observed = await confirm(isolating ? false : undefined)
    if (isolating) {
      await updateNetwork(session, network._id, { enabled: true })
      lines.push(`done: enabled network "${CI.networkName}"`)
      observed = await confirm(true)
    }
    for (const policy of wanted.filter(isAllow)) {
      const found = observed.policies.find(
        (entry) => entry.name === policy.name,
      ) as FirewallPolicy
      known.written.add(found._id)
      await updateFirewallPolicy(session, found._id, {
        ...found,
        enabled: true,
      })
      enabled.add(policy.name)
      observed = await confirm(true)
      lines.push(`done: enabled policy "${policy.name}"`)
    }
    return observed
  } catch (error) {
    return stopClosed(
      session,
      known,
      lines,
      (error as Error).message,
      isolating ? network._id : undefined,
    )
  }
}

/**
 * Creates the network, switched off, and its zone, then the policies, which
 * switch it on. Touches no switch port. What is written is decided from a read
 * made here, since the plan the caller printed may be stale.
 */
const applyPlan = async (
  session: UnifiSession,
  sources: CiSources,
  node: NodeRef,
): Promise<{ lines: string[]; observed: RunnerObserved }> => {
  const lines: string[] = []
  const observed = await observe(session)
  const plan = buildPlan(observed, sources, true)
  const failed = [
    ...plan.checks.filter((check) => !check.ok),
    ...checkNodePort(observed, node).filter((check) => check.blocks),
  ]
  if (failed.length > 0) {
    throw new StopError(
      `REFUSED: the controller changed since the plan, so nothing was written. Failed: ${failed.map((check) => check.name).join("; ")}`,
    )
  }
  if (plan.changesIsolation && clientsOnNetwork(observed).length > 0) {
    throw new StopError(`${ATTACHED} Nothing was written.`)
  }
  let networkId = ownNetwork(observed)?._id

  for (const step of plan.steps) {
    switch (step.kind) {
      case "create-network":
        networkId = (
          await createNetwork(session, { ...desiredNetwork, enabled: false })
        )._id
        break
      case "update-network": {
        // Switching it on waits for the policies.
        const { enabled: _later, ...patch } = step.patch
        if (Object.keys(patch).length === 0) {
          continue
        }
        await updateNetwork(session, step.id, patch)
        break
      }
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
        continue
    }
    lines.push(`done: ${step.summary}`)
  }
  return {
    lines,
    observed:
      plan.steps.length > 0
        ? await ensurePolicies(session, sources, lines)
        : observed,
  }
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
    // Deleting an empty zone on its name alone could take someone else's, so
    // it is left, and the run does not pass as a finished rollback.
    if (!found && (zone.network_ids ?? []).length === 0) {
      throw new StopError(
        `INCOMPLETE: zone "${CI.zoneName}" is still there and holds no network, as a rollback that stopped part way leaves it. ${LEFT_ZONE} Nothing was changed.`,
      )
    }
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
    // Off before the first block goes, so no part of the way out routes CI.
    if (network) {
      try {
        await switchOff(session, network._id)
      } catch (error) {
        throw new StopError(
          `INCOMPLETE: network "${CI.networkName}" could not be confirmed off: ${(error as Error).message} No policy was deleted. Switch it off in the UniFi console or run this again.`,
        )
      }
      lines.push(`done: switched off network "${CI.networkName}"`)
    }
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
      try {
        await deleteFirewallZone(session, zone._id)
      } catch (error) {
        throw new StopError(
          [
            ...lines,
            `INCOMPLETE: zone "${CI.zoneName}" was not deleted: ${(error as Error).message}. ${LEFT_ZONE}`,
          ].join("\n"),
        )
      }
      lines.push(`done: deleted zone "${CI.zoneName}"`)
    }
  }
  if (lines.length === 0) {
    lines.push("Nothing to remove.")
  }
  return lines
}

export { applyPlan, removeCi }
