import * as fs from "node:fs"
import { parseCiSources } from "../../../../apps/unifi/src/ci/config"
import type { CiCheck } from "../../../../apps/unifi/src/ci/rules"
import { run } from "../../../../apps/unifi/src/ci/run"
import { nodeReach, type NodeReach } from "../../../../apps/unifi/src/ci/wake"
import {
  UnifiSession,
  withUnifiSession,
} from "../../../../packages/unifi-client/src/session"
import { createHttpsTransport } from "../../../../packages/unifi-client/src/transport"

interface RouterConfig {
  host: string
  username: string
  password: string
  k8s: string
  nodeHost: string
  nodeName: string
  macbook: string
  pin: string
}

// A refusal with fixed text, so that the job's log can repeat it: any other
// error may quote an address the router or the transport gave.
class Unproven extends Error {
  constructor(
    message: string,
    /** Names from rule-names.json only. */
    readonly failed: string[] = [],
    readonly unchecked: string[] = [],
  ) {
    super(message)
  }
}

// What the reader was doing, for an error whose own text stays unrepeated.
let step = "sign-in"

export const refusal = (error: unknown) =>
  error instanceof Unproven
    ? error.message
    : `The router ${step} step did not complete`

export const report = (error: unknown) => ({
  unproven: refusal(error),
  ...(error instanceof Unproven
    ? { failed: error.failed, unchecked: error.unchecked }
    : {}),
})

// Plan and verify both run before either refuses, so that one job log names
// every rule that did not pass.
export async function checkSession(
  session: UnifiSession,
  config: RouterConfig,
  reach: NodeReach = nodeReach,
) {
  const bad: CiCheck[] = []
  const output: string[] = []
  const deps = {
    session,
    sources: parseCiSources({ macbookIps: config.macbook, k8sIp: config.k8s }),
    node: { address: config.nodeHost, hostname: config.nodeName },
    env: {},
    out: (line: string) => output.push(line),
    reach,
    notPassed: (checks: CiCheck[]) => bad.push(...checks),
  }
  step = "plan"
  const planned = await run("plan", deps)
  const unchanged = output.includes("nothing to change")
  const inPlan = bad.splice(0)
  step = "verification"
  const verified = await run("verify", deps)
  if (planned && unchanged && verified) {
    return { verified: true }
  }
  const failed = named(inPlan, bad, false)
  throw new Unproven(
    planned && unchanged
      ? "Router verification did not pass"
      : "Router plan did not pass",
    unchanged ? failed : [...failed, "plan with nothing to change"],
    named(inPlan, bad, true),
  )
}

// Plan and verify judge most rules twice, and several checks can share a rule's
// name: each name is given as often as the read with more of them had it.
const named = (
  inPlan: CiCheck[],
  inVerify: CiCheck[],
  unchecked: boolean,
): string[] => {
  const rules = (checks: CiCheck[]) =>
    checks
      .filter((check) => Boolean(check.unchecked) === unchecked)
      .map((check) => check.rule)
  const [first, second] = [rules(inPlan), rules(inVerify)]
  const times = (list: string[], rule: string) =>
    list.filter((entry) => entry === rule).length
  return [...new Set([...first, ...second])].flatMap((rule) =>
    Array<string>(Math.max(times(first, rule), times(second, rule))).fill(rule),
  )
}

export async function readRouter(config: RouterConfig, port = 443) {
  step = "sign-in"
  const transport = createHttpsTransport({
    host: config.host,
    port,
    fingerprint: config.pin,
  })
  return withUnifiSession(
    transport,
    { username: config.username, password: config.password },
    (session) => checkSession(session, config),
  )
}

async function main() {
  const config = JSON.parse(fs.readFileSync(0, "utf8")) as RouterConfig
  return readRouter(config)
}

if (require.main === module) {
  main()
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch((error) => {
      // Exit 0: the job reads the fixed reason from stdout and fails the run.
      process.stdout.write(JSON.stringify(report(error)))
    })
}
