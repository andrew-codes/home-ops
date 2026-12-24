import type { FirewallPolicyBody } from "@ha/unifi-client"

interface Connection {
  from: { zone: string; ip: string }
  to: { zone: string; ip: string; port: number }
  protocol: "tcp" | "udp" | "icmp"
  family: "IPV4" | "IPV6"
  state: "NEW" | "INVALID" | "ESTABLISHED"
}

const toNumber = (ip: string): number =>
  ip.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0)

const inRange = (ip: string, range: string): boolean => {
  const [base, bits] = range.split("/") as [string, string | undefined]
  const size = 2 ** (32 - Number(bits ?? 32))
  return Math.floor(toNumber(ip) / size) === Math.floor(toNumber(base) / size)
}

const matchesState = (
  policy: FirewallPolicyBody,
  state: Connection["state"],
): boolean =>
  policy.connection_state_type === "ALL" ||
  (policy.connection_state_type === "RESPOND_ONLY"
    ? state === "ESTABLISHED"
    : (policy.connection_states as string[]).includes(state))

const matches = (policy: FirewallPolicyBody, c: Connection): boolean => {
  const end = (
    side: "source" | "destination",
    at: { zone: string; ip: string },
  ) => {
    const want = policy[side]
    if (want?.zone_id !== at.zone) {
      return false
    }
    return (
      want.matching_target === "ANY" ||
      (want.ips ?? []).some((range) => inRange(at.ip, range))
    )
  }
  const port = policy.destination
  return (
    policy.enabled === true &&
    (policy.ip_version === "BOTH" || policy.ip_version === c.family) &&
    (policy.protocol === "all" ||
      String(policy.protocol).split("_").includes(c.protocol)) &&
    matchesState(policy, c.state) &&
    end("source", c.from) &&
    end("destination", c.to) &&
    (port?.port_matching_type !== "SPECIFIC" ||
      (c.protocol !== "icmp" &&
        String(port.port).split(",").includes(String(c.to.port))))
  )
}

/** The first matching policy, in the order given; `undefined` when none matches. */
const decidedBy = <P extends FirewallPolicyBody>(
  policies: P[],
  connection: Connection,
): P | undefined => policies.find((policy) => matches(policy, connection))

export type { Connection }
export { decidedBy }
