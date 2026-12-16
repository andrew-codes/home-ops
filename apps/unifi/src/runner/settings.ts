/**
 * The runner network for the Mac that runs CI and the captain's own macOS
 * tests. It is a routed VLAN with its own gateway and DHCP, a zone of its own
 * in the zone-based firewall, and a port profile for the Mac's switch port.
 */
const RUNNER = {
  networkName: "Runners",
  zoneName: "Runners",
  profileName: "Runner access",
  /** The profile every port has until it is given another one. */
  defaultProfileName: "All",
  vlan: 40,
  /** The gateway's own address with the prefix, as the controller stores it. */
  gatewaySubnet: "192.168.40.1/24",
  gateway: "192.168.40.1",
  dhcpStart: "192.168.40.100",
  dhcpStop: "192.168.40.199",
  leaseSeconds: 86400,
  /** Every firewall object we own starts with this, and nothing else does. */
  policyPrefix: "Runner network - ",
} as const

/**
 * The plan's mac answer. With own-shared the captain's computers start tests
 * on the Mac, so they get SSH in as well and the list of them is required.
 */
const MAC_ANSWER: "own-shared" | "own-ci" = "own-shared"

/** The SSH sources, in policy order; rollback names its policies from these without their addresses. */
const SSH_LABELS = [
  "the cluster node",
  "firstmate",
  "the captain's computers",
] as const

/** Addresses no runner may reach: RFC 1918, carrier-grade NAT and link-local. */
const PRIVATE_RANGES = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "169.254.0.0/16",
]

/**
 * What the runners may reach by name on 443. GitHub for the code and its
 * releases and container registry, and the package sources the Mac's setup
 * and the tests pull from. Edit here, run the plan and apply again.
 */
const ALLOWED_DOMAINS = [
  "github.com",
  "githubusercontent.com",
  "githubassets.com",
  "ghcr.io",
  "pkg.github.com",
  "brew.sh",
  "formulae.brew.sh",
  "npmjs.org",
  "npmjs.com",
  "yarnpkg.com",
  "pypi.org",
  "pythonhosted.org",
  "crates.io",
  "rust-lang.org",
  "golang.org",
  "go.dev",
  "rubygems.org",
  "swift.org",
  "apple.com",
  "cdn-apple.com",
]

/** A write on any other version is refused until someone has probed it and added it here. */
const KNOWN_MAJOR_VERSIONS = ["11."]

/** The captain sets this after plugging the Mac into its port. */
const CABLE_ENV = "RUNNER_MAC_CABLED"
const CABLE_CONFIRMED = "confirmed"
const linkCabled = (env: NodeJS.ProcessEnv): boolean =>
  env[CABLE_ENV] === CABLE_CONFIRMED

export {
  ALLOWED_DOMAINS,
  CABLE_CONFIRMED,
  CABLE_ENV,
  KNOWN_MAJOR_VERSIONS,
  MAC_ANSWER,
  PRIVATE_RANGES,
  RUNNER,
  SSH_LABELS,
  linkCabled,
}
