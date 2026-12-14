/**
 * The storage network, decided with the captain: VLAN 20, L2 only (no gateway,
 * no DHCP, no firewall zone). The addresses (192.168.20.0/29) live on the NAS
 * and on k8s-main, not here: UniFi only carries the VLAN.
 */
const STORAGE = {
  networkName: "Storage",
  vlan: 20,
  profileName: "Storage access",
  /** The profile every port has until it is given another one. */
  defaultProfileName: "All",
} as const

/**
 * The captain sets this after plugging the cables in. Every step that needs a
 * cable in a port is held until it is exactly this value, and then each port
 * must also show a link that is up.
 */
const CABLES_ENV = "STORAGE_LINKS_CABLED"
const CABLES_CONFIRMED = "confirmed"

const linksCabled = (env: NodeJS.ProcessEnv): boolean =>
  env[CABLES_ENV] === CABLES_CONFIRMED

export { CABLES_CONFIRMED, CABLES_ENV, STORAGE, linksCabled }
