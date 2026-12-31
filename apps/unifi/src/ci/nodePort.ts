import type { UnifiNetwork, UnifiPortProfile } from "@ha/unifi-client"

import { normalizeMac, type NodeRef } from "./config"
import type { RunnerObserved } from "./firewall"
import type { CiCheck } from "./rules"
import { CI, NODE_PORT_ENV } from "./settings"

interface NodePortCheck extends CiCheck {
  /** The port is known to drop the VLAN, as opposed to not being judged. */
  blocks: boolean
}

interface Problem {
  reason: string
  proven: boolean
}

const drops = (reason: string): Problem => ({ reason, proven: true })
const unknown = (reason: string): Problem => ({
  reason: `cannot be told: ${reason}`,
  proven: false,
})

/**
 * Why a port with these settings does not carry the CI VLAN tagged, or nothing
 * when a setting says it does. Silence and settings this does not know are not
 * a pass: a port wrongly read as passing shows up only once the VM is dead.
 */
const taggedProblem = (
  settings: Partial<UnifiPortProfile>,
  ciNetwork: UnifiNetwork | undefined,
): Problem | undefined => {
  const { forward, tagged_vlan_mgmt: tagged } = settings
  if (forward === "disabled") {
    return drops("the port is disabled")
  }
  if (ciNetwork && settings.native_networkconf_id === ciNetwork._id) {
    return drops(
      `its native network is "${CI.networkName}", which would put the node itself on the CI network`,
    )
  }
  if (tagged === "block_all") {
    return drops("it blocks every tagged VLAN")
  }
  if (tagged === "auto") {
    return undefined
  }
  if (tagged === "custom") {
    const excluded = settings.excluded_networkconf_ids
    if (!Array.isArray(excluded)) {
      return unknown(
        "it allows a custom list of tagged VLANs that the controller did not show",
      )
    }
    return ciNetwork && excluded.includes(ciNetwork._id)
      ? drops(`"${CI.networkName}" is excluded from its tagged VLANs`)
      : undefined
  }
  if (tagged === undefined && forward === "all") {
    return undefined
  }
  if (tagged === undefined && forward === "native") {
    return drops("it carries only its native network")
  }
  return unknown(
    `its settings (forward ${forward ?? "unset"}, tagged VLANs ${tagged ?? "unset"}) are not ones known to carry a tagged VLAN`,
  )
}

/** The controller's rows for the node, whether or not they say where it is. */
const nodeClients = (observed: RunnerObserved, node: NodeRef) => {
  const hostname = node.hostname.toLowerCase()
  return observed.clients.filter(
    (client) =>
      client.ip === node.address || client.hostname?.toLowerCase() === hostname,
  )
}

const locate = (
  observed: RunnerObserved,
  node: NodeRef,
): Array<{ switchMac: string; port: number }> => {
  if (node.port) {
    return [node.port]
  }
  const found = nodeClients(observed, node).flatMap((client) =>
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
const checkNodePort = (
  observed: RunnerObserved,
  node: NodeRef,
): NodePortCheck[] => {
  const ports = locate(observed, node)
  if (ports.length === 0) {
    return [
      {
        name: `the new node's switch port passes tagged VLAN ${CI.vlan} (not checked: the controller lists no wired client for the node; power it on, or set ${NODE_PORT_ENV}=<switch mac>/<port>)`,
        ok: false,
        blocks: false,
        rule: "node switch port",
        unchecked: true,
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
    // What the switch reports for the port stands over its profile, and what
    // is set on the port over both.
    const judge = (base: UnifiPortProfile | undefined): Problem | undefined =>
      taggedProblem(
        { ...base, ...port, ...override } as Partial<UnifiPortProfile>,
        ciNetwork,
      )
    const unlisted = (): Problem => {
      // A setting on the port that drops the VLAN holds whatever the profile.
      const own = judge(undefined)
      return own?.proven ? own : unknown("its port profile is not listed")
    }
    const problem = !port
      ? unknown("the port is not on that switch")
      : device?.adopted !== true
        ? unknown("the switch is not adopted")
        : profileId !== undefined && !profile
          ? unlisted()
          : judge(profile)
    return {
      name: `the new node's switch port (${at.switchMac} port ${at.port}, profile "${profile?.name ?? "none"}") passes tagged VLAN ${CI.vlan}${problem ? ` (${problem.reason})` : ""}`,
      ok: problem === undefined,
      blocks: problem?.proven === true,
      rule: "node switch port",
      unchecked: problem?.proven === false,
    }
  })
}

export type { NodePortCheck }
export { checkNodePort, locate, nodeClients, taggedProblem }
