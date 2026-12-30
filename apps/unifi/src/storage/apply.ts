import { existsSync, writeFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"

import type { PortOverride, UnifiSession } from "@ha/unifi-client"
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

import { assignProfile, portGate, releaseProfile } from "../ports"
import { type PortTarget, normalizeMac } from "./config"
import { type Made, readMade, wasMade, writeMade } from "./made"
import type { Observed, Plan } from "./plan"
import { desiredNetwork, managedProfileFields } from "./plan"
import { STORAGE } from "./settings"

const observe = async (session: UnifiSession): Promise<Observed> => ({
  networks: await listNetworks(session),
  profiles: await listPortProfiles(session),
  devices: await listDeviceConfigs(session),
  states: await listDeviceStates(session),
  clients: await listClients(session),
})

/**
 * Records the id of an object just created. The object is on the controller by
 * now, so a failure here says what was left behind: remove will refuse it.
 */
const recordMade = (
  madeFile: string,
  kind: keyof Made,
  id: string,
  what: string,
): void => {
  try {
    const made = readMade(madeFile)
    writeMade(madeFile, { ...made, [kind]: [...made[kind], id] })
  } catch (cause) {
    throw new Error(
      `Created ${what} (id ${id}) but could not record it in ${madeFile}, so the apply stopped part way. Delete it in the UniFi UI, fix the file and apply again.`,
      { cause },
    )
  }
}

/**
 * Creates the network and the profile, and records in `madeFile` the id of each
 * one it creates. Needs no cable. Returns the report lines. Never touches a port.
 */
const applyNetworkSteps = async (
  session: UnifiSession,
  plan: Plan,
  observed: Observed,
  madeFile: string,
): Promise<string[]> => {
  const lines: string[] = []
  let networkId = observed.networks.find(
    (network) => network.name === STORAGE.networkName,
  )?._id

  // A record that cannot be read or saved must stop the run before it creates
  // anything, because a later apply does not take an unrecorded object as its own.
  if (plan.networkSteps.some((step) => step.kind.startsWith("create-"))) {
    writeMade(madeFile, readMade(madeFile))
  }

  for (const step of plan.networkSteps) {
    switch (step.kind) {
      case "create-network": {
        const created = await createNetwork(session, desiredNetwork)
        networkId = created._id
        recordMade(
          madeFile,
          "networks",
          networkId,
          `network "${STORAGE.networkName}"`,
        )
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
        const created = await createPortProfile(session, {
          name: STORAGE.profileName,
          ...managedProfileFields(networkId),
        })
        recordMade(
          madeFile,
          "profiles",
          created._id,
          `port profile "${STORAGE.profileName}"`,
        )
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
 * A switch's `port_overrides` as the port phase found them, before it wrote. It is
 * a record kept in the evidence folder: nothing reads it back, and the undo reads
 * the switch fresh.
 */
export interface UndoEntry {
  deviceId: string
  before: PortOverride[]
}

/**
 * Assigns the profile to the listed ports. Every switch is read once, then each is
 * written, and only the entries of the listed ports change: the controller replaces
 * the whole `port_overrides` list, so every other entry is sent back as it was. The
 * record of the earlier overrides is written first, and the write refuses to run
 * without a file for it.
 */
const applyPortSteps = async (
  session: UnifiSession,
  plan: Plan,
  undoFile: string | undefined,
): Promise<string[]> => {
  if (undoFile === undefined) {
    throw new Error("The port phase needs an undo file; none was given.")
  }
  const profiles = await listPortProfiles(session)
  const profile = profiles.find((entry) => entry.name === STORAGE.profileName)
  if (!profile) {
    throw new Error(
      `Port profile "${STORAGE.profileName}" does not exist; run the network phase first.`,
    )
  }

  const byDevice = new Map<string, PortTarget[]>()
  for (const step of plan.portSteps) {
    byDevice.set(step.deviceId, [
      ...(byDevice.get(step.deviceId) ?? []),
      step.target,
    ])
  }
  const devices = await listDeviceConfigs(session)
  const writes: Array<{ deviceId: string; targets: PortTarget[]; written: PortOverride[]; entry: UndoEntry }> = []
  for (const [deviceId, targets] of byDevice) {
    const device = devices.find((entry) => entry._id === deviceId)
    if (!device) {
      throw new Error(`Switch ${deviceId} disappeared while applying.`)
    }
    const before = device.port_overrides ?? []
    const written = targets.reduce(
      (list, target) => assignProfile(list, target.port, profile._id),
      before,
    )
    writes.push({ deviceId, targets, written, entry: { deviceId, before } })
  }
  writeUndoFile(undoFile, writes.map((write) => write.entry))

  const lines: string[] = []
  for (const { deviceId, targets, written } of writes) {
    await setPortOverrides(session, deviceId, written)
    for (const target of targets) {
      lines.push(
        `done: ${target.role} (${target.switchMac} port ${target.port}) now has profile "${STORAGE.profileName}"`,
      )
    }
  }
  return lines
}

/** Writes the undo record once, and refuses to replace an earlier one. */
const writeUndoFile = (undoFile: string, entries: UndoEntry[]): void => {
  if (existsSync(undoFile)) {
    throw new Error(`The undo file ${undoFile} already exists; move it aside first.`)
  }
  writeFileSync(undoFile, `${JSON.stringify(entries, null, 2)}\n`, { flag: "wx" })
}

/**
 * Whether a switch that reads back after the undo holds what was sent: the port is
 * gone, and each sent entry is there with every field it was sent with. A controller
 * may add fields when it saves, so fields the sent entry does not carry are not
 * compared, but a dropped or changed entry fails.
 */
const readsBackAfterUndo = (
  after: PortOverride[],
  sent: PortOverride[],
  port: number,
): boolean => {
  if (after.some((entry) => entry.port_idx === port)) {
    return false
  }
  return (
    sent.length === after.length &&
    sent.every((entry) => {
      const got = after.find((candidate) => candidate.port_idx === entry.port_idx)
      return (
        got !== undefined &&
        Object.entries(entry).every(([key, value]) =>
          isDeepStrictEqual(Reflect.get(got, key), value),
        )
      )
    })
  )
}

/**
 * Takes port 16's override off its switch: one write of the switch's list without
 * that entry, sent after a fresh read of the switch. Nothing else in the list is
 * changed, so another port's later change is kept. The read back must match the
 * list that was sent; a difference is reported, never retried.
 */
export const undoPort16 = async (
  session: UnifiSession,
  targets: PortTarget[],
): Promise<string[]> => {
  const target = targets.find((entry) => entry.role === "pve-node-2-spare")
  if (!target) {
    throw new Error("No pve-node-2-spare port is configured, so there is no port to undo.")
  }
  const findSwitch = (devices: Awaited<ReturnType<typeof listDeviceConfigs>>) => {
    const device = devices.find(
      (entry) => normalizeMac(entry.mac) === target.switchMac,
    )
    if (!device) {
      throw new Error(`Switch ${target.switchMac} is not on the controller.`)
    }
    return device
  }

  const device = findSwitch(await listDeviceConfigs(session))
  const before = device.port_overrides ?? []
  const kept = before.filter((entry) => entry.port_idx !== target.port)
  if (kept.length === before.length) {
    return [`nothing to undo: port ${target.port} has no override on ${target.switchMac}`]
  }
  await setPortOverrides(session, device._id, kept)

  const after = findSwitch(await listDeviceConfigs(session)).port_overrides ?? []
  if (!readsBackAfterUndo(after, kept, target.port)) {
    throw new Error(
      `Switch ${target.switchMac} did not read back the list that was sent. Nothing was retried; check its port overrides in the UniFi UI before any other write.`,
    )
  }
  return [`done: ${target.role} (${target.switchMac} port ${target.port}) has no override now`]
}

/** Whether the port phase may write, and the report of why not. */
const portPhaseGate = (plan: Plan): { open: boolean; lines: string[] } =>
  portGate(plan.portsHeld, plan.portChecks)

/**
 * Takes the storage setup out: ports first (back to the default profile, or
 * the override entry dropped when it only carried the profile), then the
 * profile and the network when nothing else uses them. It writes nothing when
 * `madeFile` does not record that the tool made each of the two that is there:
 * a name is no proof, since anyone can give an object that name.
 */
const removeStorage = async (
  session: UnifiSession,
  madeFile: string,
): Promise<{ ok: boolean; lines: string[] }> => {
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
  const made = readMade(madeFile)
  const unrecorded = [
    network && !wasMade(made.networks, network._id)
      ? `network "${STORAGE.networkName}"`
      : undefined,
    profile && !wasMade(made.profiles, profile._id)
      ? `port profile "${STORAGE.profileName}"`
      : undefined,
  ].filter((name) => name !== undefined)
  if (unrecorded.length > 0) {
    return {
      ok: false,
      lines: [
        `REFUSED: ${madeFile} does not record that this tool made ${unrecorded.join(" or ")}, so nothing was changed. One made before the tool kept that record, by hand, or by a run on another computer is not on it. If the computer that ran the apply still has the record, run the remove there. Otherwise delete it in the UniFi UI only once you know it is yours and nothing uses the storage network.`,
      ],
    }
  }
  if (profile) {
    for (const device of observed.devices) {
      const overrides = device.port_overrides ?? []
      if (!overrides.some((override) => override.portconf_id === profile._id)) {
        continue
      }
      const next = releaseProfile(
        overrides,
        profile._id,
        defaultProfile?._id,
        ["port_idx", "portconf_id", "name"],
      )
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
  return { ok: true, lines }
}

export {
  applyNetworkSteps,
  applyPortSteps,
  observe,
  portPhaseGate,
  removeStorage,
}
