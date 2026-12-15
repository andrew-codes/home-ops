import type { Check } from "./plan"
import { RUNNER } from "./settings"

/** Runs one shell command on the Mac and returns what it printed. */
type Remote = (
  command: string,
) => Promise<{ code: number | null; output: string }>

interface ReachTarget {
  label: string
  host: string
  port: number
  /** `silent`: nothing may come back. `answer`: the connection must open. */
  expect: "silent" | "answer"
}

type Outcome = "answered" | "refused" | "silent" | "no-dns" | "unknown"

const HOST = /^[A-Za-z0-9.-]+$/

/**
 * What `nc -vz -G 3` on macOS printed. A refusal or an unreachable reply is an
 * answer too: something on the other side, or the router, replied, so a
 * blocked address has to stay silent until the timeout, not just fail.
 */
const classify = (output: string): Outcome => {
  const text = output.toLowerCase()
  if (text.includes("succeeded")) {
    return "answered"
  }
  if (text.includes("timed out")) {
    return "silent"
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
  return "unknown"
}

/**
 * What the Mac sees. Private addresses and a public name that is not on the
 * list must stay silent. GitHub must open, which also shows DNS works. A Mac
 * that cannot be reached fails the run: silence from a machine that was never
 * asked proves nothing.
 */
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
    label: "github.com by name",
    host: "github.com",
    port: 443,
    expect: "answer",
  },
  {
    label: "a public name that is not on the list",
    host: "example.com",
    port: 443,
    expect: "silent",
  },
]

const checkReach = async (
  remote: Remote,
  targets: ReachTarget[],
): Promise<Check[]> => {
  const checks: Check[] = []
  for (const target of targets) {
    if (!HOST.test(target.host) || !Number.isInteger(target.port)) {
      throw new Error(`${target.label} is not a host and port this can test.`)
    }
    const result = await remote(
      `nc -vz -G 3 ${target.host} ${target.port} 2>&1`,
    )
    // ssh exits 255 when it never reached the Mac. Its own text can say
    // "timed out" too, which must not read as a silent target.
    if (result.code === 255) {
      checks.push({
        name: `the Mac could not be reached over SSH, so nothing from the runner network was tested`,
        ok: false,
      })
      return checks
    }
    const outcome = classify(result.output)
    const wanted = target.expect === "silent" ? "silent" : "answered"
    checks.push({
      name: `from the runner network, ${target.label} is ${target.expect === "silent" ? "silent" : "reachable"} (saw: ${outcome})`,
      ok: outcome === wanted,
    })
  }
  return checks
}

export type { ReachTarget, Remote }
export { checkReach, classify, reachTargets }
