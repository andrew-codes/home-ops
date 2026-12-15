import type { PortOverride, UnifiSession } from "@ha/unifi-client"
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
  updateFirewallZone,
  updateNetwork,
  updatePortProfile,
} from "@ha/unifi-client"

import { observe } from "../storage/apply"
import type { SshSource } from "./config"
import type { Plan, PolicyContext, RunnerObserved } from "./plan"
import {
  desiredNetwork,
  desiredPolicies,
  diffPolicies,
  failed,
  managedProfileFields,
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

/**
 * Stops the run with the question the captain asked to be asked: this
 * controller did not keep the domain list, so the only way to open HTTPS is to
 * open it to every address. Nothing here ever does that on its own.
 */
const BY_NAME_QUESTION =
  "STOP: this controller cannot match HTTPS by name, so the runner network was not given any way to the internet. Ask the captain whether general HTTPS (port 443 to any public address) is acceptable. Nothing opens it until they say so."

const sortedJson = (list: string[] | undefined): string =>
  JSON.stringify([...(list ?? [])].sort())

const keepsDomains = (
  stored:
    | { destination?: { matching_target?: string; web_domains?: string[] } }
    | undefined,
  wanted: string[] | undefined,
): boolean =>
  stored?.destination?.matching_target === "WEB" &&
  sortedJson(stored.destination.web_domains) === sortedJson(wanted)

/**
 * Writes the policies in their evaluation order. A policy that matches by
 * name is read back right after it is written: a controller that ignores the
 * domain list would otherwise turn it into an allow of all HTTPS. If it did,
 * the write is undone, the blocks are still written, and the run stops.
 */
const ensurePolicies = async (
  session: UnifiSession,
  sources: SshSource[],
  lines: string[],
): Promise<void> => {
  const zones = await listFirewallZones(session)
  const policies = await listFirewallPolicies(session)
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
  const context: PolicyContext = {
    runnersZone: runners._id,
    gatewayZone: gateway._id,
    externalZone: external._id,
    internalZone: internal._id,
    otherZones: zones.filter((zone) => zone._id !== runners._id),
    sources,
  }
  let stopped = false
  for (const change of diffPolicies(policies, desiredPolicies(context))) {
    const isWeb = change.policy.destination?.matching_target === "WEB"
    if (isWeb && stopped) {
      continue
    }
    const previous =
      change.kind === "update"
        ? policies.find((entry) => entry._id === change.id)
        : undefined
    let id = change.kind === "update" ? change.id : undefined
    try {
      if (change.kind === "create") {
        id = (await createFirewallPolicy(session, change.policy))._id
      } else {
        await updateFirewallPolicy(session, change.id, change.policy)
      }
    } catch (error) {
      if (!isWeb) {
        throw error
      }
      lines.push(
        `FAIL: the controller rejected "${change.policy.name}": ${(error as Error).message}`,
      )
      stopped = true
      continue
    }
    if (isWeb) {
      const stored = (await listFirewallPolicies(session)).find(
        (entry) => entry._id === id,
      )
      if (!keepsDomains(stored, change.policy.destination?.web_domains)) {
        if (previous && id) {
          await updateFirewallPolicy(session, id, previous)
        } else if (id) {
          await deleteFirewallPolicy(session, id)
        }
        lines.push(
          `FAIL: the controller did not keep the domain list of "${change.policy.name}"; it was undone.`,
        )
        stopped = true
        continue
      }
    }
    lines.push(`done: ${change.kind} policy "${change.policy.name}"`)
  }
  if (stopped) {
    throw new Error([...lines, BY_NAME_QUESTION].join("\n"))
  }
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
      case "ensure-zone": {
        if (!networkId) {
          throw new Error(
            "The runner network has no id, so its zone cannot hold it.",
          )
        }
        const zone = (await listFirewallZones(session)).find(
          (entry) => entry.name === RUNNER.zoneName,
        )
        if (!zone) {
          await createFirewallZone(session, {
            name: RUNNER.zoneName,
            network_ids: [networkId],
          })
        } else {
          await updateFirewallZone(session, zone._id, {
            network_ids: [...new Set([...(zone.network_ids ?? []), networkId])],
          })
        }
        break
      }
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
    const overrides: PortOverride[] = (device.port_overrides ?? []).map(
      (override) => ({ ...override }),
    )
    const existing = overrides.find(
      (override) => override.port_idx === step.target.port,
    )
    if (existing) {
      existing.portconf_id = profile._id
    } else {
      overrides.push({ port_idx: step.target.port, portconf_id: profile._id })
    }
    await setPortOverrides(session, step.deviceId, overrides)
    lines.push(`done: ${step.summary}`)
  }
  return lines
}

/** Whether the port phase may write, and the report of why not. */
const portPhaseGate = (plan: Plan): { open: boolean; lines: string[] } => {
  if (plan.portsHeld.length > 0) {
    return { open: false, lines: plan.portsHeld.map((held) => `HELD: ${held}`) }
  }
  const bad = failed(plan.portChecks)
  const lines = bad.map((check) => `FAIL: ${check.name}`)
  if (bad.length > 0) {
    lines.push("REFUSED: a port check failed, so no port was changed.")
  }
  return { open: bad.length === 0, lines }
}

/**
 * Takes the runner network out: the Mac's port back to the default profile,
 * our policies, the profile, the network and then its zone. Only objects
 * carrying our names go, and the network only when it is the one we made.
 */
const removeRunner = async (session: UnifiSession): Promise<string[]> => {
  const lines: string[] = []
  const observed = await observeRunner(session)
  const network = observed.networks.find(
    (entry) => entry.name === RUNNER.networkName,
  )
  const profile = observed.profiles.find(
    (entry) => entry.name === RUNNER.profileName,
  )
  const defaultProfile = observed.profiles.find(
    (entry) => entry.name === RUNNER.defaultProfileName,
  )

  if (profile) {
    if (!defaultProfile) {
      throw new Error(
        `Profile "${RUNNER.defaultProfileName}" was not found, so ports cannot be put back.`,
      )
    }
    for (const device of observed.devices) {
      const overrides = device.port_overrides ?? []
      if (!overrides.some((override) => override.portconf_id === profile._id)) {
        continue
      }
      const next = overrides.flatMap((override): PortOverride[] => {
        if (override.portconf_id !== profile._id) {
          return [override]
        }
        const onlyOurs = Object.keys(override).every((key) =>
          ["port_idx", "portconf_id", "name"].includes(key),
        )
        return onlyOurs
          ? []
          : [{ ...override, portconf_id: defaultProfile._id }]
      })
      await setPortOverrides(session, device._id, next)
      lines.push(
        `done: ports of ${device.name ?? device.mac} put back on "${RUNNER.defaultProfileName}"`,
      )
    }
  }

  for (const policy of observed.policies) {
    if (policy.name.startsWith(RUNNER.policyPrefix)) {
      await deleteFirewallPolicy(session, policy._id)
      lines.push(`done: deleted policy "${policy.name}"`)
    }
  }

  if (profile) {
    const stillUsed = (await listDeviceConfigs(session)).some((device) =>
      (device.port_overrides ?? []).some(
        (override) => override.portconf_id === profile._id,
      ),
    )
    if (stillUsed) {
      lines.push(`KEPT: profile "${RUNNER.profileName}" is still on a port`)
    } else {
      await deletePortProfile(session, profile._id)
      lines.push(`done: deleted port profile "${RUNNER.profileName}"`)
    }
  }

  const ours =
    network !== undefined &&
    Number(network.vlan) === RUNNER.vlan &&
    network.ip_subnet === RUNNER.gatewaySubnet
  if (network && !ours) {
    lines.push(
      `KEPT: network "${RUNNER.networkName}" is not the one this made (VLAN ${network.vlan}, ${network.ip_subnet ?? "no subnet"})`,
    )
  } else if (network) {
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

  const zone = (await listFirewallZones(session)).find(
    (entry) => entry.name === RUNNER.zoneName,
  )
  if (zone) {
    const others = (zone.network_ids ?? []).filter((id) => id !== network?._id)
    if (others.length > 0) {
      lines.push(`KEPT: zone "${RUNNER.zoneName}" holds other networks`)
    } else if (
      (await listNetworks(session)).some((entry) => entry._id === network?._id)
    ) {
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
  applyPlan,
  applyPortSteps,
  observeRunner,
  portPhaseGate,
  removeRunner,
}
