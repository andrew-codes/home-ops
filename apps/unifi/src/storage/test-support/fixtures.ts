import type {
  UnifiClientRecord,
  UnifiDeviceConfig,
  UnifiDeviceState,
  UnifiNetwork,
  UnifiPortProfile,
} from "@ha/unifi-client"

import type { PortTarget } from "../config"
import type { Observed } from "../plan"

const SWITCH = "ac:8b:a9:00:00:01"
/** The second switch, where pve-node-2's storage port sits (port 16). */
const MAIN_SWITCH = "ac:8b:a9:00:00:02"

const defaultNetwork: UnifiNetwork = {
  _id: "net-default",
  name: "Default",
  purpose: "corporate",
  vlan_enabled: false,
  ip_subnet: "10.0.0.1/8",
}

const storageNetwork: UnifiNetwork = {
  _id: "net-storage",
  name: "Storage",
  purpose: "vlan-only",
  enabled: true,
  vlan_enabled: true,
  vlan: 20,
}

const allProfile: UnifiPortProfile = {
  _id: "prof-all",
  name: "All",
  forward: "all",
  attr_no_delete: true,
}

const storageProfile: UnifiPortProfile = {
  _id: "prof-storage",
  name: "Storage access",
  forward: "native",
  native_networkconf_id: "net-storage",
  tagged_vlan_mgmt: "block_all",
  isolation: false,
}

const targets: PortTarget[] = [
  { role: "nas-nic2", switchMac: SWITCH, port: 6 },
  { role: "pve-spare", switchMac: SWITCH, port: 7 },
]

const switchConfig = (
  overrides: UnifiDeviceConfig["port_overrides"] = [],
  mac: string = SWITCH,
): UnifiDeviceConfig => ({
  _id: mac === SWITCH ? "dev-1" : "dev-2",
  mac,
  name: "Rack switch",
  model: "USW-Pro-XG-10-PoE",
  type: "usw",
  adopted: true,
  port_overrides: overrides,
})

const switchState = (
  ports: Array<{ idx: number; up: boolean; speed: number; profile?: string }>,
  mac: string = SWITCH,
): UnifiDeviceState => ({
  mac,
  name: "Rack switch",
  model: "USW-Pro-XG-10-PoE",
  type: "usw",
  version: "7.6.11",
  port_table: ports.map((port) => ({
    port_idx: port.idx,
    up: port.up,
    speed: port.speed,
    media: "GE",
    portconf_id: port.profile ?? "prof-all",
  })),
})

const observed = (partial: Partial<Observed> = {}): Observed => ({
  networks: [defaultNetwork],
  profiles: [allProfile],
  devices: [switchConfig()],
  states: [
    switchState([
      { idx: 6, up: true, speed: 1000 },
      { idx: 7, up: true, speed: 1000 },
    ]),
  ],
  clients: [] as UnifiClientRecord[],
  ...partial,
})

export {
  MAIN_SWITCH,
  SWITCH,
  allProfile,
  defaultNetwork,
  observed,
  storageNetwork,
  storageProfile,
  switchConfig,
  switchState,
  targets,
}
