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

/**
 * Shows the probes below came from the Mac on the runner network: the Mac's
 * default route has to leave through an interface that holds an address in
 * the runner subnet, towards the runner gateway, and that address has to be
 * the one SSH was made to. Without it, SSH to any other machine, or an
 * alternate interface, would stand in for the runner network.
 */
const checkEgress = async (
  remote: Remote,
  sshHost: string,
): Promise<Check[]> => {
  const result = await remote(
    'IF=$(route -n get default | awk \'/interface:/{print $2}\'); echo "if=$IF"; echo "addr=$(ipconfig getifaddr $IF)"; route -n get default | awk \'/gateway:/{print "gw="$2}\'',
  )
  if (result.code === 255) {
    return [
      {
        name: "the Mac could not be reached over SSH, so nothing from the runner network was tested",
        ok: false,
      },
    ]
  }
  const addr = /addr=(\S+)/.exec(result.output)?.[1] ?? ""
  const gw = /gw=(\S+)/.exec(result.output)?.[1] ?? ""
  const [first, last] = subnetRange()
  const value = IPV4.test(addr)
    ? addr.split(".").reduce((n, o) => n * 256 + Number(o), 0)
    : -1
  return [
    {
      name: `the Mac's default route leaves through an address in the runner network (saw ${addr || "none"}, gateway ${gw || "none"})`,
      ok: value >= first && value <= last && gw === RUNNER.gateway,
    },
    {
      name: `RUNNER_MAC_SSH is that address, not another machine or a name (${sshHost})`,
      ok: IPV4.test(sshHost) && sshHost === addr,
    },
  ]
}

const checkReach = async (
  remote: Remote,
  targets: ReachTarget[],
  sshHost: string,
): Promise<Check[]> => {
  const checks = await checkEgress(remote, sshHost)
  if (checks.some((check) => !check.ok)) {
    return checks
  }
  for (const target of targets) {
    if (!HOST.test(target.host) || !Number.isInteger(target.port)) {
      throw new Error(`${target.label} is not a host and port this can test.`)
    }
    if (target.expect === "https") {
      const result = await remote(
        `curl -sS -o /dev/null --max-time 10 -w 'http=%{http_code}' https://${target.host}/ 2>&1`,
      )
      const status = Number(/http=(\d{3})/.exec(result.output)?.[1] ?? 0)
      checks.push({
        name: `from the runner network, ${target.label} answers an HTTPS request (saw: status ${status || "none"})`,
        ok: result.code === 0 && status >= 200 && status < 400,
      })
      continue
    }
    const result = await remote(
      `nc -vz -G 3 ${target.host} ${target.port} 2>&1`,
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
  }
  return checks
}

export type { ReachTarget, Remote }
export { checkReach, classify, reachTargets }
