import type { UnifiSession } from "@ha/unifi-client"
import {
  createNetwork,
  createPortProfile,
  deleteNetwork,
  deletePortProfile,
  listClients,
  listDeviceConfigs,
  listDeviceStates,
  listNetworks,
  listPortProfiles,
  setPortOverrides,
  updateNetwork,
  updatePortProfile,
} from "@ha/unifi-client"
import type { PortOverride } from "@ha/unifi-client"

import type { PortTarget } from "./config"
import type { Observed, Plan } from "./plan"
import { desiredNetwork, failed, managedProfileFields } from "./plan"
import { STORAGE } from "./settings"

const observe = async (session: UnifiSession): Promise<Observed> => ({
  networks: await listNetworks(session),
  profiles: await listPortProfiles(session),
  devices: await listDeviceConfigs(session),
  states: await listDeviceStates(session),
  clients: await listClients(session),
})

/**
 * Creates the network and the profile. Needs no cable. Returns the report
 * lines. Never touches a port.
 */
const applyNetworkSteps = async (
  session: UnifiSession,
  plan: Plan,
  observed: Observed,
): Promise<string[]> => {
  const lines: string[] = []
  let networkId = observed.networks.find(
    (network) => network.name === STORAGE.networkName,
  )?._id

  for (const step of plan.networkSteps) {
    switch (step.kind) {
      case "create-network": {
        const created = await createNetwork(session, desiredNetwork)
        networkId = created._id
        break
      }
      case "update-network":
        await updateNetwork(session, step.id, step.patch)
        break
      case "create-profile": {
        if (!networkId) {
          throw new Error(
            "The storage network has no id, so the profile cannot point at it.",
          )
        }
        await createPortProfile(session, {
          name: STORAGE.profileName,
          ...managedProfileFields(networkId),
        })
        break
      }
      case "update-profile":
        await updatePortProfile(session, step.id, step.patch)
        break
    }
    lines.push(`done: ${step.summary}`)
  }
  return lines
}

/**
 * Assigns the profile to the listed ports. Each switch is read again right
 * before it is written, and only the entries of the listed ports change: the
 * controller replaces the whole `port_overrides` list, so every other entry is
 * sent back as it was.
 */
const applyPortSteps = async (
  session: UnifiSession,
  plan: Plan,
): Promise<string[]> => {
  const profiles = await listPortProfiles(session)
  const profile = profiles.find((entry) => entry.name === STORAGE.profileName)
  if (!profile) {
    throw new Error(
      `Port profile "${STORAGE.profileName}" does not exist; run the network phase first.`,
    )
  }

  const lines: string[] = []
  const byDevice = new Map<string, PortTarget[]>()
  for (const step of plan.portSteps) {
    byDevice.set(step.deviceId, [
      ...(byDevice.get(step.deviceId) ?? []),
      step.target,
    ])
  }
  for (const [deviceId, targets] of byDevice) {
    const device = (await listDeviceConfigs(session)).find(
      (entry) => entry._id === deviceId,
    )
    if (!device) {
      throw new Error(`Switch ${deviceId} disappeared while applying.`)
    }
    const overrides: PortOverride[] = (device.port_overrides ?? []).map(
      (override) => ({ ...override }),
    )
    for (const target of targets) {
      const existing = overrides.find(
        (override) => override.port_idx === target.port,
      )
      if (existing) {
        existing.portconf_id = profile._id
      } else {
        overrides.push({ port_idx: target.port, portconf_id: profile._id })
      }
    }
    await setPortOverrides(session, deviceId, overrides)
    for (const target of targets) {
      lines.push(
        `done: ${target.role} (${target.switchMac} port ${target.port}) now has profile "${STORAGE.profileName}"`,
      )
    }
  }
  return lines
}

/** Whether the port phase may write, and the report of why not. */
const portPhaseGate = (plan: Plan): { open: boolean; lines: string[] } => {
  const lines: string[] = []
  if (plan.portsHeld.length > 0) {
    return { open: false, lines: plan.portsHeld.map((held) => `HELD: ${held}`) }
  }
  const bad = failed(plan.portChecks)
  for (const check of bad) {
    lines.push(`FAIL: ${check.name}`)
  }
  if (bad.length > 0) {
    lines.push("REFUSED: a port check failed, so no port was changed.")
  }
  return { open: bad.length === 0, lines }
}

/**
 * Takes the storage setup out: ports first (back to the default profile, or
 * the override entry dropped when it only carried the profile), then the
 * profile and the network when nothing else uses them.
 */
const removeStorage = async (session: UnifiSession): Promise<string[]> => {
  const lines: string[] = []
  const observed = await observe(session)
  const network = observed.networks.find(
    (entry) => entry.name === STORAGE.networkName,
  )
  const profile = observed.profiles.find(
    (entry) => entry.name === STORAGE.profileName,
  )
  const defaultProfile = observed.profiles.find(
    (entry) => entry.name === STORAGE.defaultProfileName,
  )
  if (profile) {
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
        if (onlyOurs) {
          return []
        }
        // Without a profile named All the controller has no default to point
        // at, so the profile is removed from the override and the port keeps
        // its other settings.
        if (!defaultProfile) {
          const rest: PortOverride = { ...override }
          delete rest.portconf_id
          return [rest]
        }
        return [{ ...override, portconf_id: defaultProfile._id }]
      })
      await setPortOverrides(session, device._id, next)
      lines.push(
        defaultProfile
          ? `done: ports of ${device.name ?? device.mac} put back on "${STORAGE.defaultProfileName}"`
          : `done: ports of ${device.name ?? device.mac} cleared of "${STORAGE.profileName}" (no "${STORAGE.defaultProfileName}" profile on this controller)`,
      )
    }
    const after = await listDeviceConfigs(session)
    const stillUsed = after.some((device) =>
      (device.port_overrides ?? []).some(
        (override) => override.portconf_id === profile._id,
      ),
    )
    if (stillUsed) {
      lines.push(`KEPT: profile "${STORAGE.profileName}" is still on a port`)
    } else {
      await deletePortProfile(session, profile._id)
      lines.push(`done: deleted port profile "${STORAGE.profileName}"`)
    }
  }
  if (network) {
    const usedBy = (await listPortProfiles(session)).filter(
      (entry) => entry.native_networkconf_id === network._id,
    )
    if (usedBy.length > 0) {
      lines.push(
        `KEPT: network "${STORAGE.networkName}" is the native network of ${usedBy.map((p) => p.name).join(", ")}`,
      )
    } else {
      await deleteNetwork(session, network._id)
      lines.push(`done: deleted network "${STORAGE.networkName}"`)
    }
  }
  if (lines.length === 0) {
    lines.push("Nothing to remove.")
  }
  return lines
}

export {
  applyNetworkSteps,
  applyPortSteps,
  observe,
  portPhaseGate,
  removeStorage,
}
