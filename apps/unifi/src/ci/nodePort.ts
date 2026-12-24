import type { UnifiNetwork, UnifiPortProfile } from "@ha/unifi-client"

import type { Check } from "../ports"
import { normalizeMac } from "../runner/config"
import type { RunnerObserved } from "../runner/plan"
import type { NodeRef } from "./config"
import { CI, NODE_PORT_ENV } from "./settings"

/**
 * Whether a port with these settings carries the CI VLAN tagged, or why not.
 * The port override wins over its profile. A setting this does not know is a
 * refusal: a port wrongly read as passing shows up only once the VM is dead.
 */
const taggedProblem = (
  settings: Partial<UnifiPortProfile>,
  ciNetwork: UnifiNetwork | undefined,
): string | undefined => {
  const { forward, tagged_vlan_mgmt: tagged } = settings
  if (forward === "disabled") {
    return "the port is disabled"
  }
  if (ciNetwork && settings.native_networkconf_id === ciNetwork._id) {
    return `its native network is "${CI.networkName}", which would put the node itself on the CI network`
  }
  if (tagged === "block_all") {
    return "it blocks every tagged VLAN"
  }
  if (tagged === "auto") {
    return undefined
  }
  if (tagged === "custom") {
    const excluded = settings.excluded_networkconf_ids
    if (!Array.isArray(excluded)) {
      return "it allows a custom list of tagged VLANs that the controller did not show"
    }
    return ciNetwork && excluded.includes(ciNetwork._id)
      ? `"${CI.networkName}" is excluded from its tagged VLANs`
      : undefined
  }
  if (tagged === undefined && (forward === undefined || forward === "all")) {
    return undefined
  }
  return `its settings (forward ${forward ?? "unset"}, tagged VLANs ${tagged ?? "unset"}) are not ones known to carry a tagged VLAN`
}

const locate = (
  observed: RunnerObserved,
  node: NodeRef,
): Array<{ switchMac: string; port: number }> => {
  if (node.port) {
    return [node.port]
  }
  const hostname = node.hostname.toLowerCase()
  const found = observed.clients
    .filter(
      (client) =>
        client.ip === node.address ||
        client.hostname?.toLowerCase() === hostname,
    )
    .flatMap((client) =>
      client.sw_mac !== undefined && client.sw_port !== undefined
        ? [{ switchMac: normalizeMac(client.sw_mac), port: client.sw_port }]
        : [],
    )
  return [
    ...new Map(found.map((at) => [`${at.switchMac}/${at.port}`, at])).values(),
  ]
}

/**
 * The new node's switch port has to pass the CI VLAN tagged: the VM's NIC is
 * tagged on the node's bridge, and nothing here changes that port. The port is
 * found through the controller's client list.
 */
const checkNodePort = (observed: RunnerObserved, node: NodeRef): Check[] => {
  const ports = locate(observed, node)
  if (ports.length === 0) {
    return [
      {
        name: `the new node's switch port passes tagged VLAN ${CI.vlan} (not checked: the controller lists no wired client for the node; power it on, or set ${NODE_PORT_ENV}=<switch mac>/<port>)`,
        ok: false,
      },
    ]
  }
  const ciNetwork = observed.networks.find(
    (network) => network.name === CI.networkName,
  )
  return ports.map((at) => {
    const device = observed.devices.find(
      (entry) => normalizeMac(entry.mac) === at.switchMac,
    )
    const port = observed.states
      .find((entry) => normalizeMac(entry.mac) === at.switchMac)
      ?.port_table?.find((entry) => entry.port_idx === at.port)
    const override = device?.port_overrides?.find(
      (entry) => entry.port_idx === at.port,
    )
    const profileId = override?.portconf_id ?? port?.portconf_id
    const profile = observed.profiles.find((entry) => entry._id === profileId)
    const problem = !port
      ? "the port is not on that switch"
      : profileId !== undefined && !profile
        ? "its port profile is not listed"
        : taggedProblem(
            { ...profile, ...override } as Partial<UnifiPortProfile>,
            ciNetwork,
          )
    return {
      name: `the new node's switch port (${at.switchMac} port ${at.port}, profile "${profile?.name ?? "none"}") passes tagged VLAN ${CI.vlan}${problem ? ` (${problem})` : ""}`,
      ok: problem === undefined,
    }
  })
}

export { checkNodePort, taggedProblem }
