import * as fs from "node:fs"
import { parseCiSources } from "../../../../apps/unifi/src/ci/config"
import { run } from "../../../../apps/unifi/src/ci/run"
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
class Unproven extends Error {}

// What the reader was doing, for an error whose own text stays unrepeated.
let step = "sign-in"

export const refusal = (error: unknown) =>
  error instanceof Unproven
    ? error.message
    : `The router ${step} step did not complete`

const dependencies = (
  session: UnifiSession,
  config: RouterConfig,
  output: string[],
) => ({
  session,
  sources: parseCiSources({ macbookIps: config.macbook, k8sIp: config.k8s }),
  node: { address: config.nodeHost, hostname: config.nodeName },
  env: {},
  out: (line: string) => output.push(line),
})

const planRule = async (session: UnifiSession, config: RouterConfig) => {
  const output: string[] = []
  step = "plan"
  const passed = await run("plan", dependencies(session, config, output))
  if (!passed || !output.includes("nothing to change")) {
    throw new Unproven("Router plan did not pass")
  }
}

const verificationRule = async (
  session: UnifiSession,
  config: RouterConfig,
) => {
  step = "verification"
  if (!(await run("verify", dependencies(session, config, [])))) {
    throw new Unproven("Router verification did not pass")
  }
}

export async function checkSession(
  session: UnifiSession,
  config: RouterConfig,
) {
  await planRule(session, config)
  await verificationRule(session, config)
  return { verified: true }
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
      process.stdout.write(JSON.stringify({ unproven: refusal(error) }))
    })
}
