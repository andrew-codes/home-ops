import type { Check } from "../ports"
import { IPV4 } from "./config"
import { RUNNER } from "./settings"

/** Runs one shell command on the Mac and returns what it printed and its exit status. */
type Remote = (
  command: string,
) => Promise<{ code: number | null; output: string }>

interface ReachTarget {
  label: string
  host: string
  port: number
  /**
   * `silent`: nothing may come back, not even a refusal. `https`: a real
   * HTTPS request must get a page, which shows DNS, the name rule and TLS work.
   */
  expect: "silent" | "https"
  /** Also send a UDP DNS query to it: UDP 53 is the path DNS tunnelling would use. */
  udpDns?: true
}

type Outcome = "answered" | "refused" | "silent" | "no-dns" | "unknown"

const HOST = /^[A-Za-z0-9.-]+$/

/**
 * What `nc -vz -G 3` on macOS printed, with its exit status. Any reply wins
 * over a timeout in the same output: a refusal or an unreachable answer means
 * something on the way replied, so a blocked address has to stay silent until
 * the timeout. Output and status that disagree are unknown, never silent.
 */
const classify = (output: string, code: number | null): Outcome => {
  const text = output.toLowerCase()
  if (text.includes("succeeded")) {
    return code === 0 ? "answered" : "unknown"
  }
  if (
    text.includes("refused") ||
    text.includes("no route to host") ||
    text.includes("unreachable") ||
    text.includes("host is down")
  ) {
    return "refused"
  }
  if (
    text.includes("nodename nor servname") ||
    text.includes("name or service not known") ||
    text.includes("could not resolve")
  ) {
    return "no-dns"
  }
  if (text.includes("timed out")) {
    return code !== null && code !== 0 ? "silent" : "unknown"
  }
  return "unknown"
}

/**
 * What `dig` printed for a query that must get no answer. Any IPv4 answer
 * fails; a refusal or unreachable reply means something on the way answered,
 * so only a timeout with no answer is silent.
 */
const classifyDns = (output: string, code: number | null): Outcome => {
  const text = output.toLowerCase()
  // A truncated reply is still a reply: the query is UDP-only, but the
  // server answered it.
  if (text.includes("truncated")) {
    return "answered"
  }
  // Any line that is not a dig comment or a dig error is an answer, even when a timeout
  // follows it.
  if (
    output
      .split("\n")
      .some(
        (line) =>
          line.trim() !== "" &&
          !line.trim().startsWith(";") &&
          !line.trim().startsWith("dig:"),
      )
  ) {
    return "answered"
  }
  if (
    text.includes("refused") ||
    text.includes("unreachable") ||
    text.includes("no route to host") ||
    text.includes("host is down")
  ) {
    return "refused"
  }
  // "no servers could be reached" alone is dig's summary and also what a
  // local failure ends with, so only a line that says the query timed out
  // counts as silence. Newer dig names the server ("communications error to
  // ADDR: timed out"); the BIND 9.10.6 that macOS ships prints
  // "connection timed out; no servers could be reached".
  if (
    (/communications error to \S+: timed out/.test(text) ||
      /connection timed out; no servers could be reached/.test(text)) &&
    code !== null &&
    code !== 0
  ) {
    return "silent"
  }
  return "unknown"
}

/** The services the Mac must not reach, and the two it must. */
const reachTargets = (input: {
  private: Array<{ label: string; host: string; port: number }>
}): ReachTarget[] => [
  ...input.private.map((target) => ({ ...target, expect: "silent" as const })),
  {
    label: "the runner gateway's own address",
    host: RUNNER.gateway,
    port: 443,
    expect: "silent",
  },
  {
    label: "a public DNS resolver, 8.8.8.8",
    host: "8.8.8.8",
    port: 53,
    expect: "silent",
    udpDns: true,
  },
  { label: "github.com", host: "github.com", port: 443, expect: "https" },
  {
    label: "pypi.org, a package source",
    host: "pypi.org",
    port: 443,
    expect: "https",
  },
  {
    label: "a public name that is not on the list",
    host: "example.com",
    port: 443,
    expect: "silent",
  },
]

const subnetRange = (): [number, number] => {
  const base = RUNNER.gateway
    .split(".")
    .reduce((n, o) => n * 256 + Number(o), 0)
  const first = Math.floor(base / 256) * 256
  return [first, first + 255]
}

const IFACE = /^[A-Za-z][A-Za-z0-9]*$/

/**
 * Shows the probes below came from the Mac on the runner network: the Mac's
 * default route has to leave through an interface that holds an address in
 * the runner subnet, towards the runner gateway, the address has to be the one
 * SSH was made to, DHCP has to have come from the runner gateway, and the
 * gateway has to answer DNS when asked directly. Without it, SSH to any other
 * machine, or an alternate interface, would stand in for the runner network.
 * Returns the interface and address the probes are bound to when they hold.
 */
const checkEgress = async (
  remote: Remote,
  sshHost: string,
): Promise<{ checks: Check[]; iface?: string; addr?: string }> => {
  const result = await remote(
    `IF=$(route -n get default | awk '/interface:/{print $2}'); echo "if=$IF"; echo "addr=$(ipconfig getifaddr $IF)"; route -n get default | awk '/gateway:/{print "gw="$2}'; echo "dhcp=$(ipconfig getpacket $IF 2>/dev/null | awk '/server_identifier/{print $NF}')"`,
  )
  if (result.code === 255) {
    return {
      checks: [
        {
          name: "the Mac could not be reached over SSH, so nothing from the runner network was tested",
          ok: false,
        },
      ],
    }
  }
  const iface = /if=(\S+)/.exec(result.output)?.[1] ?? ""
  const addr = /addr=(\S+)/.exec(result.output)?.[1] ?? ""
  const gw = /gw=(\S+)/.exec(result.output)?.[1] ?? ""
  const dhcp = /dhcp=(\S+)/.exec(result.output)?.[1] ?? ""
  const [first, last] = subnetRange()
  const value = IPV4.test(addr)
    ? addr.split(".").reduce((n, o) => n * 256 + Number(o), 0)
    : -1
  const inNetwork =
    value >= first &&
    value <= last &&
    gw === RUNNER.gateway &&
    IFACE.test(iface)
  const checks: Check[] = [
    {
      name: `the Mac's default route leaves through an address in the runner network (saw ${addr || "none"}, gateway ${gw || "none"})`,
      ok: inNetwork,
    },
    {
      name: `RUNNER_MAC_SSH is that address, not another machine or a name (${sshHost})`,
      ok: IPV4.test(sshHost) && sshHost === addr,
    },
    {
      name: `the Mac's DHCP lease came from the runner gateway (saw ${dhcp || "none"})`,
      ok: dhcp === RUNNER.gateway,
    },
  ]
  if (!checks.every((check) => check.ok)) {
    return { checks }
  }
  const dns = await remote(
    `dig +short +time=3 +tries=1 -4 -b ${addr} @${RUNNER.gateway} github.com A 2>&1`,
  )
  checks.push({
    name: "the runner gateway answers a DNS query for github.com when asked directly",
    ok:
      dns.code === 0 &&
      dns.output.split("\n").some((line) => IPV4.test(line.trim())),
  })
  return { checks, iface, addr }
}

const checkReach = async (
  remote: Remote,
  targets: ReachTarget[],
  sshHost: string,
): Promise<Check[]> => {
  const egress = await checkEgress(remote, sshHost)
  const checks = egress.checks
  const { iface, addr } = egress
  if (checks.some((check) => !check.ok) || !iface || !addr) {
    return checks
  }
  for (const target of targets) {
    if (!HOST.test(target.host) || !Number.isInteger(target.port)) {
      throw new Error(`${target.label} is not a host and port this can test.`)
    }
    // A route to this one destination that leaves another way would let a
    // probe pass or fail for a reason that is not the runner network.
    const route = await remote(
      `route -n get ${target.host} 2>&1 | awk '/interface:/{print $2}'`,
    )
    const via = route.output.trim()
    if (route.code === 255) {
      checks.push({
        name: "the Mac could not be reached over SSH, so nothing from the runner network was tested",
        ok: false,
      })
      return checks
    }
    checks.push({
      name: `${target.label}: the Mac's route to it leaves through the runner interface (saw ${via || "none"})`,
      ok: via === iface,
    })
    if (via !== iface) {
      continue
    }
    if (target.expect === "https") {
      const result = await remote(
        `curl -sS -4 --noproxy '*' --interface ${addr} -o /dev/null --max-time 10 -w 'http=%{http_code}' https://${target.host}/ 2>&1`,
      )
      const status = Number(/http=(\d{3})/.exec(result.output)?.[1] ?? 0)
      checks.push({
        name: `from the runner network, ${target.label} answers an HTTPS request (saw: status ${status || "none"})`,
        ok: result.code === 0 && status >= 200 && status < 400,
      })
      continue
    }
    const result = await remote(
      `nc -4 -vz -G 3 -s ${addr} ${target.host} ${target.port} 2>&1`,
    )
    // ssh exits 255 when it never reached the Mac. Its own text can say
    // "timed out" too, which must not read as a silent target.
    if (result.code === 255) {
      checks.push({
        name: "the Mac could not be reached over SSH, so nothing from the runner network was tested",
        ok: false,
      })
      return checks
    }
    const outcome = classify(result.output, result.code)
    checks.push({
      name: `from the runner network, ${target.label} is silent (saw: ${outcome})`,
      ok: outcome === "silent",
    })
    if (target.udpDns) {
      const dns = await remote(
        `dig +short +notcp +ignore +time=3 +tries=1 -4 -b ${addr} @${target.host} github.com A 2>&1`,
      )
      if (dns.code === 255) {
        checks.push({
          name: "the Mac could not be reached over SSH, so nothing from the runner network was tested",
          ok: false,
        })
        return checks
      }
      const answer = classifyDns(dns.output, dns.code)
      checks.push({
        name: `from the runner network, a UDP DNS query to ${target.label} gets no answer (saw: ${answer})`,
        ok: answer === "silent",
      })
    }
  }
  return checks
}

export type { ReachTarget, Remote }
export { checkReach, classify, classifyDns, reachTargets }
