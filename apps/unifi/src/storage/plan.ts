import type {
  UnifiClientRecord,
  UnifiDeviceConfig,
  UnifiDeviceState,
  UnifiNetwork,
  UnifiPortProfile,
} from "@ha/unifi-client"

import type { PortTarget } from "./config"
import { normalizeMac } from "./config"
import { STORAGE } from "./settings"

/** Everything the plan reads from the controller. Nothing here is written. */
interface Observed {
  networks: UnifiNetwork[]
  profiles: UnifiPortProfile[]
  devices: UnifiDeviceConfig[]
  states: UnifiDeviceState[]
  clients: UnifiClientRecord[]
}

interface Check {
  name: string
  ok: boolean
}

type NetworkStep =
  | { kind: "create-network"; summary: string }
  | {
      kind: "update-network"
      summary: string
      id: string
      patch: Partial<UnifiNetwork>
    }
  | { kind: "create-profile"; summary: string }
  | {
      kind: "update-profile"
      summary: string
      id: string
      patch: Partial<UnifiPortProfile>
    }

interface PortStep {
  kind: "assign-port"
  summary: string
  target: PortTarget
  deviceId: string
  previousProfile: string
}

interface Plan {
  /** Creating the network and the profile needs no cable. */
  networkSteps: NetworkStep[]
  networkChecks: Check[]
  /** Assigning ports needs the cable in: see `portsHeld` and `portChecks`. */
  portSteps: PortStep[]
  portChecks: Check[]
  /** Set when the port phase cannot run yet, and why. */
  portsHeld: string[]
}

const managedProfileFields = (networkId: string) => ({
  forward: "native",
  native_networkconf_id: networkId,
  tagged_vlan_mgmt: "block_all",
  isolation: false,
})

const desiredNetwork = {
  name: STORAGE.networkName,
  purpose: "vlan-only",
  enabled: true,
  vlan_enabled: true,
  vlan: STORAGE.vlan,
  networkgroup: "LAN",
}

/** The profile id a port has now: its override first, then what it reports. */
const currentProfileId = (
  config: UnifiDeviceConfig,
  state: UnifiDeviceState | undefined,
  port: number,
): string | undefined =>
  config.port_overrides?.find((override) => override.port_idx === port)
    ?.portconf_id ??
  state?.port_table?.find((entry) => entry.port_idx === port)?.portconf_id

const buildPlan = (
  observed: Observed,
  targets: PortTarget[],
  options: { cabled: boolean },
): Plan => {
  const networkSteps: NetworkStep[] = []
  const networkChecks: Check[] = []

  const sameVlan = observed.networks.filter(
    (network) =>
      Number(network.vlan) === STORAGE.vlan &&
      network.name !== STORAGE.networkName,
  )
  networkChecks.push({
    name: `VLAN ${STORAGE.vlan} is not used by another network${
      sameVlan.length
        ? ` (used by ${sameVlan.map((n) => n.name).join(", ")})`
        : ""
    }`,
    ok: sameVlan.length === 0,
  })

  const network = observed.networks.find(
    (entry) => entry.name === STORAGE.networkName,
  )
  if (!network) {
    networkSteps.push({
      kind: "create-network",
      summary: `create network "${STORAGE.networkName}": VLAN ${STORAGE.vlan}, L2 only (vlan-only), no gateway, no DHCP`,
    })
  } else {
    const matches =
      network.purpose === desiredNetwork.purpose &&
      Number(network.vlan) === STORAGE.vlan
    networkChecks.push({
      name: `existing network "${STORAGE.networkName}" is vlan-only on VLAN ${STORAGE.vlan} (found ${network.purpose}, VLAN ${network.vlan})`,
      ok: matches,
    })
    if (matches && network.enabled === false) {
      networkSteps.push({
        kind: "update-network",
        id: network._id,
        patch: { enabled: true },
        summary: `enable network "${STORAGE.networkName}"`,
      })
    }
  }

  const profile = observed.profiles.find(
    (entry) => entry.name === STORAGE.profileName,
  )
  const networkId = network?._id
  if (!profile) {
    networkSteps.push({
      kind: "create-profile",
      summary: `create port profile "${STORAGE.profileName}": native "${STORAGE.networkName}", no tagged VLANs, no isolation`,
    })
  } else if (networkId) {
    const wanted = managedProfileFields(networkId)
    const patch = Object.fromEntries(
      Object.entries(wanted).filter(
        ([key, value]) => profile[key as keyof UnifiPortProfile] !== value,
      ),
    )
    if (Object.keys(patch).length > 0) {
      networkSteps.push({
        kind: "update-profile",
        id: profile._id,
        patch,
        summary: `update port profile "${STORAGE.profileName}": ${Object.keys(patch).join(", ")}`,
      })
    }
  }

  const portChecks: Check[] = []
  const portSteps: PortStep[] = []
  const portsHeld: string[] = []

  if (targets.length === 0) {
    portsHeld.push(
      "No ports are listed in apps/unifi/src/storage/ports.json. Port assignment is skipped. Run `yarn nx run unifi:probe`, pick the free ports, then fill the file in.",
    )
  } else if (!options.cabled) {
    portsHeld.push(
      "PAUSED until the cables are in: STORAGE_LINKS_CABLED is not 'confirmed'. Plug the NAS NIC 2, the pve-next storage port and the pve-node-2 storage port into the listed ports, then set STORAGE_LINKS_CABLED=confirmed.",
    )
  }

  const defaultProfile = observed.profiles.find(
    (entry) => entry.name === STORAGE.defaultProfileName,
  )
  for (const target of targets) {
    const label = `${target.role} (${target.switchMac} port ${target.port})`
    const config = observed.devices.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const state = observed.states.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    portChecks.push({
      name: `${label}: the switch is adopted`,
      ok: config?.adopted === true,
    })
    const portState = state?.port_table?.find(
      (entry) => entry.port_idx === target.port,
    )
    portChecks.push({
      name: `${label}: the port exists`,
      ok: portState !== undefined,
    })
    if (!config || !portState) {
      continue
    }

    portChecks.push({
      name: `${label}: link is up (${portState.speed ?? 0} Mbit/s)`,
      ok: portState.up === true,
    })

    const current = currentProfileId(config, state, target.port)
    const ours = profile?._id
    const isDefault = current === undefined || current === defaultProfile?._id
    const alreadyOurs = ours !== undefined && current === ours
    portChecks.push({
      name: `${label}: the port is unused (profile "${STORAGE.defaultProfileName}") or already "${STORAGE.profileName}"`,
      ok: isDefault || alreadyOurs,
    })

    if (target.expectedMacs) {
      const seen = observed.clients.filter(
        (client) =>
          client.sw_mac !== undefined &&
          normalizeMac(client.sw_mac) === target.switchMac &&
          client.sw_port === target.port,
      )
      const strangers = seen.filter(
        (client) => !target.expectedMacs?.includes(normalizeMac(client.mac)),
      )
      portChecks.push({
        name: `${label}: only expected clients behind the port${
          strangers.length
            ? ` (also ${strangers.map((c) => c.mac).join(", ")})`
            : ""
        }`,
        ok: strangers.length === 0,
      })
    }

    if (!alreadyOurs) {
      portSteps.push({
        kind: "assign-port",
        target,
        deviceId: config._id,
        previousProfile: current ?? defaultProfile?._id ?? "(none)",
        summary: `${label}: assign profile "${STORAGE.profileName}" (was ${current === defaultProfile?._id || !current ? `"${STORAGE.defaultProfileName}"` : current})`,
      })
    }
  }

  return { networkSteps, networkChecks, portSteps, portChecks, portsHeld }
}

const failed = (checks: Check[]): Check[] => checks.filter((check) => !check.ok)

export type { Check, NetworkStep, Observed, Plan, PortStep }
export {
  buildPlan,
  currentProfileId,
  desiredNetwork,
  failed,
  managedProfileFields,
}
