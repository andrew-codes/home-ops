/**
 * The network of the CI VMs on the new Proxmox node (resources/k8s-ci and
 * resources/windows-ci). A routed VLAN with its own zone: CI reaches the internet
 * and nothing at home. The VMs have static addresses and use public DNS, so there is no DHCP and nothing on
 * the router is open to it.
 */
const CI = {
  networkName: "CI",
  zoneName: "CI",
  vlan: 50,
  /** The gateway's own address with the prefix, as the controller stores it. */
  gatewaySubnet: "192.168.50.1/24",
  gateway: "192.168.50.1",
  /** Every firewall object we own starts with this, and nothing else does. */
  policyPrefix: "CI network - ",
} as const

/** SSH and the Kubernetes API, for provision and deploy from the MacBook Pro. */
const SSH_PORT = 22
const KUBERNETES_API_PORT = 6443

/**
 * What k8s-main scrapes on the CI VM, and all it may reach there: the node
 * exporter and the runner listener's NodePort. They share one policy, so a
 * changed list is an update in place and never a new rule behind the block.
 */
const CI_METRIC_PORTS = [9100, 30080]

/**
 * The storage network has no gateway and no zone, so it is blocked by its
 * range. apps/unifi does not hold it anywhere else: the hosts own it.
 */
const STORAGE_RANGE = "192.168.20.0/29"

/** Set to "apply" to write, or to "remove" to take the setup out. */
const APPLY_ENV = "UNIFI_CI"

/** The address or addresses of Andrew's MacBook Pro, comma separated. */
const MACBOOK_ENV = "CI_MACBOOK_IPS"

/** `<switch mac>/<port>`, for when the controller does not list the node as a client. */
const NODE_PORT_ENV = "CI_NODE_PORT"

/** Addresses no CI VM may reach: RFC 1918, carrier-grade NAT and link-local. */
const PRIVATE_RANGES = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "169.254.0.0/16",
]

/** A write on any other version is refused until someone has probed it and added it here. */
const KNOWN_MAJOR_VERSIONS = ["11."]

export {
  APPLY_ENV,
  CI,
  CI_METRIC_PORTS,
  KNOWN_MAJOR_VERSIONS,
  KUBERNETES_API_PORT,
  MACBOOK_ENV,
  NODE_PORT_ENV,
  PRIVATE_RANGES,
  SSH_PORT,
  STORAGE_RANGE,
}
