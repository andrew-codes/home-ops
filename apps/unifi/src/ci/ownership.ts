import type { FirewallZone, UnifiNetwork } from "@ha/unifi-client"

import { CI } from "./settings"

// Apart from plan.ts so that the runner network, which plan.ts imports, can ask
// which zone is the CI network's.

const isOurNetwork = (network: UnifiNetwork): boolean =>
  network.purpose === "corporate" &&
  Number(network.vlan) === CI.vlan &&
  network.ip_subnet === CI.gatewaySubnet

const holdsOnly = (zone: FirewallZone, network: UnifiNetwork): boolean =>
  (zone.network_ids ?? []).length === 1 && zone.network_ids?.[0] === network._id

/** The zone named for CI that holds the CI network this makes, and no other. */
const ciZoneOf = (
  zones: FirewallZone[],
  networks: UnifiNetwork[],
): FirewallZone | undefined =>
  zones.find(
    (zone) =>
      zone.name === CI.zoneName &&
      networks.some(
        (network) =>
          network.name === CI.networkName &&
          isOurNetwork(network) &&
          holdsOnly(zone, network),
      ),
  )

export { ciZoneOf, holdsOnly, isOurNetwork }
