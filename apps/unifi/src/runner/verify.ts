import { ciZoneOf } from "../ci/ownership"
import { wantedFor } from "../ci/plan"
import type { RunnerPort, SshSource } from "./config"
import { normalizeMac } from "./config"
import type { Check } from "../ports"
import { currentProfileId } from "../storage/plan"
import type { RunnerObserved } from "./plan"
import {
  blockedZones,
  conflictingAllows,
  desiredPolicies,
  duplicateNames,
  isOurNetwork,
  managedProfileFields,
  networkDrift,
  orderProblem,
  samePolicy,
  zoneByKey,
} from "./plan"
import { RUNNER } from "./settings"

/**
 * Read-only PASS/FAIL checks of what the runner setup looks like on the
 * controller. What really answers from the runner network is `reach.ts`.
 */
const verifyRunner = (
  observed: RunnerObserved,
  ports: RunnerPort[],
  sources: SshSource[],
  options: { ports: boolean } = { ports: true },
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
      name: `network is ours and as planned: VLAN ${RUNNER.vlan}, gateway ${RUNNER.gatewaySubnet}, DHCP ${RUNNER.dhcpStart} to ${RUNNER.dhcpStop} on, no IPv6, enabled`,
      ok:
        isOurNetwork(network) &&
        Object.keys(networkDrift(network)).length === 0,
    })
  }

  const zone = observed.zones.find((entry) => entry.name === RUNNER.zoneName)
  checks.push({
    name: `zone "${RUNNER.zoneName}" holds the runner network and nothing else`,
    ok:
      zone !== undefined &&
      network !== undefined &&
      (zone.network_ids ?? []).length === 1 &&
      zone.network_ids?.[0] === network._id,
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
      name: `profile is native on "${RUNNER.networkName}", blocks tagged VLANs and has no isolation`,
      ok: Object.entries(managedProfileFields(network._id)).every(
        ([key, value]) => profile[key as keyof typeof profile] === value,
      ),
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
      otherZones: blockedZones(observed.zones, observed.networks),
      sources,
    })
    const found = wanted.map((policy) =>
      observed.policies.find((entry) => entry.name === policy.name),
    )
    wanted.forEach((policy, at) => {
      const stored = found[at]
      checks.push({
        name: `policy "${policy.name}" is in place as planned`,
        ok: stored !== undefined && samePolicy(stored, policy),
      })
    })
    const order = orderProblem(
      observed.policies.filter((entry) =>
        entry.name.startsWith(RUNNER.policyPrefix),
      ),
      wanted,
    )
    checks.push({
      name: `the policies are evaluated in the planned order (their index rises)${order ? ` (${order})` : ""}`,
      ok: order === undefined,
    })
    const duplicated = duplicateNames(observed.policies)
    checks.push({
      name: `each policy of ours is listed once${duplicated.length ? ` (twice: ${duplicated.join(", ")})` : ""}`,
      ok: duplicated.length === 0,
    })
    const extra = conflictingAllows(
      observed.policies,
      zone._id,
      new Set(wanted.map((policy) => policy.name)),
    )
    checks.push({
      name: `no other policy allows traffic into or out of "${RUNNER.zoneName}", and every other zone's new connections in are blocked except the SSH sources${extra.length ? ` (found ${extra.map((p) => p.name).join(", ")})` : ""}`,
      ok: extra.length === 0,
    })
  } else {
    checks.push({
      name: "the runner zone and the Internal, Gateway and External zones exist",
      ok: false,
    })
  }

  // The CI network's zone gets no block from here, so its own blocks between
  // the two have to be there.
  const ciZone = ciZoneOf(observed.zones, observed.networks)
  if (ciZone && zone) {
    const facing = (
      wantedFor(observed.zones, { macbook: [], k8sMain: [] }) ?? []
    ).filter(
      (policy) =>
        policy.action === "BLOCK" &&
        (policy.source?.zone_id === zone._id ||
          policy.destination?.zone_id === zone._id),
    )
    checks.push({
      name: `the CI network blocks "${RUNNER.zoneName}" both ways (run yarn nx run unifi:ci-apply if not)`,
      ok:
        facing.length === 2 &&
        facing.every((policy) => {
          const stored = observed.policies.find(
            (entry) => entry.name === policy.name,
          )
          return stored !== undefined && samePolicy(stored, policy)
        }),
    })
  }

  if (options.ports && ports.length === 0) {
    checks.push({
      name: "the Mac's port is listed in runner ports.json",
      ok: false,
    })
  }
  for (const target of options.ports ? ports : []) {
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
      ok: config?.adopted === true && port !== undefined,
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
    checks.push({
      name: `${label}: the port is not an uplink`,
      ok: port.is_uplink !== true,
    })
    notes.push(`${label}: link speed ${port.speed ?? 0} Mbit/s`)
  }
  return { checks, notes }
}

/**
 * Joins the address the probes ran from to the controller's own client list:
 * the client that holds that address has to be on the configured switch and
 * port (and be one of the expected MACs when those are set). Without the
 * join, a probe from any machine at that address could stand for the Mac.
 */
const checkProbedClient = (
  observed: RunnerObserved,
  ports: RunnerPort[],
  sshHost: string,
): Check[] => {
  const client = observed.clients.find((entry) => entry.ip === sshHost)
  if (!client) {
    return [
      {
        name: `the controller lists a client at ${sshHost || "no address"}, so the probes can be tied to a port`,
        ok: false,
      },
    ]
  }
  const onPort = ports.some(
    (target) =>
      client.sw_mac !== undefined &&
      normalizeMac(client.sw_mac) === normalizeMac(target.switchMac) &&
      client.sw_port === target.port &&
      (!target.expectedMacs?.length ||
        target.expectedMacs
          .map(normalizeMac)
          .includes(normalizeMac(client.mac))),
  )
  return [
    {
      name: `the client at ${sshHost} is on the configured switch port (controller saw switch ${client.sw_mac ?? "none"} port ${client.sw_port ?? "none"})`,
      ok: onPort,
    },
  ]
}

export { checkProbedClient, verifyRunner }
