import type {
  FirewallPolicy,
  FirewallPolicyBody,
  UnifiSession,
} from "@ha/unifi-client"
import {
  createFirewallPolicy,
  createFirewallZone,
  createNetwork,
  createPortProfile,
  deleteFirewallPolicy,
  deleteFirewallZone,
  deleteNetwork,
  deletePortProfile,
  listDeviceConfigs,
  listFirewallPolicies,
  listFirewallZones,
  listNetworks,
  listPortProfiles,
  setPortOverrides,
  updateFirewallPolicy,
  updateNetwork,
  updatePortProfile,
} from "@ha/unifi-client"

import { assignProfile, portGate, releaseProfile } from "../ports"
import { observe } from "../storage/apply"
import type { SshSource } from "./config"
import type { Plan, PolicyContext, RunnerObserved } from "./plan"
import {
  desiredNetwork,
  desiredPolicies,
  diffPolicies,
  isOurNetwork,
  managedProfileFields,
  orderProblem,
  samePolicy,
  zoneByKey,
} from "./plan"
import { RUNNER } from "./settings"

const observeRunner = async (
  session: UnifiSession,
): Promise<RunnerObserved> => ({
  ...(await observe(session)),
  zones: await listFirewallZones(session),
  policies: await listFirewallPolicies(session),
})

/** A run that stopped on purpose, with what the captain needs to read. */
class StopError extends Error {}

/**
 * The question the captain asked to be asked: this controller did not keep
 * the domain list, so the only way to open HTTPS is to open it to every
 * address. Nothing here ever does that on its own.
 */
const BY_NAME_QUESTION =
  "STOP: this controller cannot match HTTPS by name, so the runner network was not given any way to the internet. Ask the captain whether general HTTPS (port 443 to any public address) is acceptable. Nothing opens it until they say so."

const UNKNOWN_OUTCOME =
  "STOP: the result of writing the HTTPS rule could not be confirmed. The rule was left disabled, so nothing reaches the internet. Run nx run unifi:runner-plan to see where it stands, then apply again."

const isWeb = (policy: FirewallPolicyBody): boolean =>
  policy.destination?.matching_target === "WEB"

const find = (
  list: FirewallPolicy[],
  name: string,
): FirewallPolicy | undefined => list.find((entry) => entry.name === name)

/**
 * Writes the policies in their evaluation order, with the HTTPS allow staged.
 * It is written disabled with everything else, and enabled only after the
 * whole set has been read back and every deny is confirmed in place. Then it
 * is read back once more. A controller that rejects it or drops its domain
 * list gets the question for the captain. A write whose result cannot be read
 * leaves the rule disabled, so no failure leaves an allow that is not
 * confirmed.
 */
const ensurePolicies = async (
  session: UnifiSession,
  sources: SshSource[],
  lines: string[],
): Promise<void> => {
  const zones = await listFirewallZones(session)
  const runners = zones.find((zone) => zone.name === RUNNER.zoneName)
  const external = zoneByKey(zones, "external")
  const gateway = zoneByKey(zones, "gateway")
  const internal = zones.find(
    (zone) =>
      zone.zone_key?.toLowerCase() === "internal" ||
      zone.name.toLowerCase() === "internal",
  )
  if (!runners || !external || !gateway || !internal) {
    throw new Error(
      "The Runners, Internal, Gateway and External zones are needed before the policies.",
    )
  }
  const wanted = desiredPolicies({
    runnersZone: runners._id,
    gatewayZone: gateway._id,
    externalZone: external._id,
    internalZone: internal._id,
    otherZones: zones.filter((zone) => zone._id !== runners._id),
    sources,
  })
  const ours = (await listFirewallPolicies(session)).filter((policy) =>
    policy.name.startsWith(RUNNER.policyPrefix),
  )
  const problem = orderProblem(ours, wanted)
  if (problem) {
    throw new StopError(
      `REFUSED: ${problem}. Nothing was written. Take the policies out with UNIFI_RUNNER=remove and apply again.`,
    )
  }

  let rejected = false
  for (const change of diffPolicies(ours, wanted)) {
    const staged = isWeb(change.policy)
      ? { ...change.policy, enabled: false }
      : change.policy
    try {
      if (change.kind === "create") {
        await createFirewallPolicy(session, staged)
      } else {
        await updateFirewallPolicy(session, change.id, staged)
      }
    } catch (error) {
      if (!isWeb(change.policy)) {
        throw error
      }
      lines.push(
        `FAIL: the controller rejected "${change.policy.name}": ${(error as Error).message}`,
      )
      rejected = true
      continue
    }
    lines.push(`done: ${change.kind} policy "${change.policy.name}"`)
  }

  const web = wanted.find(isWeb)
  let stored: FirewallPolicy[]
  try {
    stored = await listFirewallPolicies(session)
  } catch {
    throw new StopError([...lines, UNKNOWN_OUTCOME].join("\n"))
  }
  const missingDeny = wanted.filter((policy) => {
    const found = find(stored, policy.name)
    return !isWeb(policy) && (found === undefined || !samePolicy(found, policy))
  })
  if (missingDeny.length > 0) {
    throw new StopError(
      [
        ...lines,
        `STOP: ${missingDeny.map((p) => p.name).join(", ")} did not read back as written. The HTTPS rule stays disabled.`,
      ].join("\n"),
    )
  }
  if (!web) {
    return
  }
  const staged = find(stored, web.name)
  const holds =
    staged !== undefined &&
    (samePolicy(staged, { ...web, enabled: false }) || samePolicy(staged, web))
  if (rejected || !staged || !holds) {
    if (staged && !rejected) {
      lines.push(
        `FAIL: the controller did not keep the domain list of "${web.name}"; it is left disabled.`,
      )
      await deleteFirewallPolicy(session, staged._id).catch(() => undefined)
    }
    throw new StopError([...lines, BY_NAME_QUESTION].join("\n"))
  }

  if (samePolicy(staged, web)) {
    return
  }
  try {
    await updateFirewallPolicy(session, staged._id, {
      ...staged,
      enabled: true,
    })
    const after = find(await listFirewallPolicies(session), web.name)
    if (!after || !samePolicy(after, web)) {
      throw new Error("the enabled rule did not read back as written")
    }
  } catch {
    await updateFirewallPolicy(session, staged._id, {
      ...staged,
      enabled: false,
    }).catch(() => undefined)
    throw new StopError([...lines, UNKNOWN_OUTCOME].join("\n"))
  }
  lines.push(
    `done: enabled policy "${web.name}" after the denies were confirmed`,
  )
}

/**
 * Creates the network, its zone and the profile, then the policies. Needs no
 * cable and never touches a port.
 */
const applyPlan = async (
  session: UnifiSession,
  plan: Plan,
  observed: RunnerObserved,
  sources: SshSource[],
): Promise<string[]> => {
  const lines: string[] = []
  let networkId = observed.networks.find(
    (network) => network.name === RUNNER.networkName,
  )?._id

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
            "The runner network has no id, so its zone cannot hold it.",
          )
        }
        await createFirewallZone(session, {
          name: RUNNER.zoneName,
          network_ids: [networkId],
        })
        break
      case "create-profile":
        if (!networkId) {
          throw new Error(
            "The runner network has no id, so the profile cannot point at it.",
          )
        }
        await createPortProfile(session, {
          name: RUNNER.profileName,
          ...managedProfileFields(networkId),
        })
        break
      case "update-profile":
        await updatePortProfile(session, step.id, step.patch)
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
 * Assigns the profile to the Mac's port. The switch is read again right
 * before it is written and only that port's entry changes, because the
 * controller replaces the whole `port_overrides` list.
 */
const applyPortSteps = async (
  session: UnifiSession,
  plan: Plan,
): Promise<string[]> => {
  const profile = (await listPortProfiles(session)).find(
    (entry) => entry.name === RUNNER.profileName,
  )
  if (!profile) {
    throw new Error(
      `Port profile "${RUNNER.profileName}" does not exist; run the network phase first.`,
    )
  }
  const lines: string[] = []
  for (const step of plan.portSteps) {
    const device = (await listDeviceConfigs(session)).find(
      (entry) => entry._id === step.deviceId,
    )
    if (!device) {
      throw new Error(`Switch ${step.deviceId} disappeared while applying.`)
    }
    await setPortOverrides(
      session,
      step.deviceId,
      assignProfile(device.port_overrides ?? [], step.target.port, profile._id),
    )
    lines.push(`done: ${step.summary}`)
  }
  return lines
}

const portPhaseGate = (plan: Plan): { open: boolean; lines: string[] } =>
  portGate(plan.portsHeld, plan.portChecks)

/**
 * Takes the runner network out, in the order that keeps the firewall until
 * the Mac is off the network: the Mac's port first, each switch read again
 * right before it is written; then, only if no port still has the profile, our
 * policies, the profile, the network and its zone. Only objects that pass the
 * same ownership test apply uses go.
 */
const removeRunner = async (session: UnifiSession): Promise<string[]> => {
  const lines: string[] = []
  const observed = await observeRunner(session)
  const found = observed.networks.find(
    (entry) => entry.name === RUNNER.networkName,
  )
  const network = found && isOurNetwork(found) ? found : undefined
  if (found && !network) {
    lines.push(
      `KEPT: network "${RUNNER.networkName}" is not the one this made (VLAN ${found.vlan}, ${found.ip_subnet ?? "no subnet"})`,
    )
  }
  const profile = observed.profiles.find(
    (entry) => entry.name === RUNNER.profileName,
  )
  const profileOurs =
    profile !== undefined &&
    network !== undefined &&
    profile.native_networkconf_id === network._id
  if (profile && !profileOurs) {
    lines.push(
      `KEPT: port profile "${RUNNER.profileName}" is not the one this made`,
    )
  }
  const zone = observed.zones.find((entry) => entry.name === RUNNER.zoneName)
  const zoneOurs =
    zone !== undefined &&
    (network
      ? (zone.network_ids ?? []).length === 1 &&
        zone.network_ids?.[0] === network._id
      : (zone.network_ids ?? []).length === 0 && !found)
  if (zone && !zoneOurs) {
    lines.push(`KEPT: zone "${RUNNER.zoneName}" is not the one this made`)
  }

  if (profile && profileOurs) {
    const defaultProfile = observed.profiles.find(
      (entry) => entry.name === RUNNER.defaultProfileName,
    )
    if (!defaultProfile) {
      throw new Error(
        `Profile "${RUNNER.defaultProfileName}" was not found, so ports cannot be put back.`,
      )
    }
    for (const listed of observed.devices) {
      const device = (await listDeviceConfigs(session)).find(
        (entry) => entry._id === listed._id,
      )
      const overrides = device?.port_overrides ?? []
      if (!device || !overrides.some((o) => o.portconf_id === profile._id)) {
        continue
      }
      await setPortOverrides(
        session,
        device._id,
        releaseProfile(overrides, profile._id, defaultProfile._id),
      )
      lines.push(
        `done: ports of ${device.name ?? device.mac} put back on "${RUNNER.defaultProfileName}"`,
      )
    }
    const stillUsed = (await listDeviceConfigs(session)).some((device) =>
      (device.port_overrides ?? []).some(
        (override) => override.portconf_id === profile._id,
      ),
    )
    if (stillUsed) {
      lines.push(
        `KEPT: profile "${RUNNER.profileName}" is still on a port, so the firewall policies were left in place`,
      )
      return lines
    }
  }

  if (zone && zoneOurs) {
    for (const policy of (await listFirewallPolicies(session)).filter(
      (entry) =>
        entry.name.startsWith(RUNNER.policyPrefix) &&
        (entry.source?.zone_id === zone._id ||
          entry.destination?.zone_id === zone._id),
    )) {
      await deleteFirewallPolicy(session, policy._id)
      lines.push(`done: deleted policy "${policy.name}"`)
    }
  }
  if (profile && profileOurs) {
    await deletePortProfile(session, profile._id)
    lines.push(`done: deleted port profile "${RUNNER.profileName}"`)
  }
  if (network) {
    const usedBy = (await listPortProfiles(session)).filter(
      (entry) => entry.native_networkconf_id === network._id,
    )
    if (usedBy.length > 0) {
      lines.push(
        `KEPT: network "${RUNNER.networkName}" is the native network of ${usedBy.map((p) => p.name).join(", ")}`,
      )
    } else {
      await deleteNetwork(session, network._id)
      lines.push(`done: deleted network "${RUNNER.networkName}"`)
    }
  }
  if (zone && zoneOurs) {
    const stillThere = (await listNetworks(session)).some(
      (entry) => entry._id === network?._id,
    )
    if (stillThere) {
      lines.push(
        `KEPT: zone "${RUNNER.zoneName}" still holds the runner network`,
      )
    } else {
      await deleteFirewallZone(session, zone._id)
      lines.push(`done: deleted zone "${RUNNER.zoneName}"`)
    }
  }
  if (lines.length === 0) {
    lines.push("Nothing to remove.")
  }
  return lines
}

export {
  BY_NAME_QUESTION,
  StopError,
  UNKNOWN_OUTCOME,
  applyPlan,
  applyPortSteps,
  observeRunner,
  portPhaseGate,
  removeRunner,
}
