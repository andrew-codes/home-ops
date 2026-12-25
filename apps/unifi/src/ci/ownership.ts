import type { FirewallZone, UnifiNetwork } from "@ha/unifi-client"

import { CI } from "./settings"

const isOurNetwork = (network: UnifiNetwork): boolean =>
  network.purpose === "corporate" &&
  Number(network.vlan) === CI.vlan &&
  network.ip_subnet === CI.gatewaySubnet

const holdsOnly = (zone: FirewallZone, network: UnifiNetwork): boolean =>
  (zone.network_ids ?? []).length === 1 && zone.network_ids?.[0] === network._id

export { holdsOnly, isOurNetwork }
