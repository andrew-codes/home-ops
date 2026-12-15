import type { RunnerPort, SshSource } from "./config"
import { normalizeMac } from "./config"
import type { Check, RunnerObserved } from "./plan"
import { desiredPolicies, sameEssence, zoneByKey } from "./plan"
import { currentProfileId } from "../storage/plan"
import { RUNNER } from "./settings"

/**
 * Read-only PASS/FAIL checks of what the runner setup looks like on the
 * controller. What really answers from the runner network is `reach.ts`.
 */
const verifyRunner = (
  observed: RunnerObserved,
  ports: RunnerPort[],
  sources: SshSource[],
): { checks: Check[]; notes: string[] } => {
  const checks: Check[] = []
  const notes: string[] = []

  const network = observed.networks.find(
    (entry) => entry.name === RUNNER.networkName,
  )
  checks.push({
    name: `network "${RUNNER.networkName}" exists`,
    ok: network !== undefined,
  })
  if (network) {
    checks.push({
      name: `network is on VLAN ${RUNNER.vlan}, gateway ${RUNNER.gatewaySubnet}, DHCP on and enabled`,
      ok:
        Number(network.vlan) === RUNNER.vlan &&
        network.ip_subnet === RUNNER.gatewaySubnet &&
        network.dhcpd_enabled === true &&
        network.enabled !== false,
    })
  }

  const zone = observed.zones.find((entry) => entry.name === RUNNER.zoneName)
  checks.push({
    name: `zone "${RUNNER.zoneName}" holds the runner network`,
    ok:
      zone !== undefined &&
      network !== undefined &&
      (zone.network_ids ?? []).includes(network._id),
  })

  const profile = observed.profiles.find(
    (entry) => entry.name === RUNNER.profileName,
  )
  checks.push({
    name: `port profile "${RUNNER.profileName}" exists`,
    ok: profile !== undefined,
  })
  if (profile && network) {
    checks.push({
      name: `profile has "${RUNNER.networkName}" as native network and blocks tagged VLANs`,
      ok:
        profile.native_networkconf_id === network._id &&
        profile.tagged_vlan_mgmt === "block_all",
    })
  }

  const external = zoneByKey(observed.zones, "external")
  const gateway = zoneByKey(observed.zones, "gateway")
  const internal = observed.zones.find(
    (entry) =>
      entry.zone_key?.toLowerCase() === "internal" ||
      entry.name.toLowerCase() === "internal",
  )
  if (zone && external && gateway && internal) {
    const wanted = desiredPolicies({
      runnersZone: zone._id,
      gatewayZone: gateway._id,
      externalZone: external._id,
      internalZone: internal._id,
      otherZones: observed.zones.filter((entry) => entry._id !== zone._id),
      sources,
    })
    const found = wanted.map((policy) =>
      observed.policies.find((entry) => entry.name === policy.name),
    )
    wanted.forEach((policy, at) => {
      const stored = found[at]
      checks.push({
        name: `policy "${policy.name}" is in place as planned`,
        ok: stored !== undefined && sameEssence(stored, policy),
      })
    })
    const indices = found.map((entry) => entry?.index)
    checks.push({
      name: "the policies are evaluated in the planned order (their index rises)",
      ok:
        indices.every((index) => typeof index === "number") &&
        indices.every(
          (index, at) =>
            at === 0 || (index as number) > (indices[at - 1] as number),
        ),
    })
    const ours = new Set(wanted.map((policy) => policy.name))
    const extra = observed.policies.filter(
      (policy) =>
        !ours.has(policy.name) &&
        policy.enabled !== false &&
        policy.action === "ALLOW" &&
        (policy.source?.zone_id === zone._id ||
          policy.destination?.zone_id === zone._id),
    )
    checks.push({
      name: `no other policy allows traffic into or out of "${RUNNER.zoneName}"${extra.length ? ` (found ${extra.map((p) => p.name).join(", ")})` : ""}`,
      ok: extra.length === 0,
    })
  } else {
    checks.push({
      name: "the runner zone and the Internal, Gateway and External zones exist",
      ok: false,
    })
  }

  if (ports.length === 0) {
    notes.push(
      "No port is listed in runner ports.json yet, so no port was checked.",
    )
  }
  for (const target of ports) {
    const label = `the Mac (${target.switchMac} port ${target.port})`
    const config = observed.devices.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const state = observed.states.find(
      (device) => normalizeMac(device.mac) === target.switchMac,
    )
    const port = state?.port_table?.find(
      (entry) => entry.port_idx === target.port,
    )
    checks.push({
      name: `${label}: the port exists on an adopted switch`,
      ok: config !== undefined && port !== undefined,
    })
    if (!config || !port) {
      continue
    }
    checks.push({
      name: `${label}: has profile "${RUNNER.profileName}"`,
      ok:
        profile !== undefined &&
        currentProfileId(config, state, target.port) === profile._id,
    })
    checks.push({ name: `${label}: link is up`, ok: port.up === true })
    notes.push(`${label}: link speed ${port.speed ?? 0} Mbit/s`)
  }
  return { checks, notes }
}

export { verifyRunner }
