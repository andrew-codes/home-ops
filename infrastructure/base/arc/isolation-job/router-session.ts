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

export async function readSession(session: UnifiSession, config: RouterConfig) {
  const output: string[] = []
  const sources = parseCiSources({
    macbookIps: config.macbook,
    k8sIp: config.k8s,
  })
  const deps = {
    session,
    sources,
    node: { address: config.nodeHost, hostname: config.nodeName },
    env: {},
    out: (line: string) => output.push(line),
  }
  step = "plan"
  if (!(await run("plan", deps)) || !output.includes("nothing to change")) {
    throw new Unproven("Router plan did not pass")
  }
  step = "verification"
  if (!(await run("verify", deps))) {
    throw new Unproven("Router verification did not pass")
  }

  const rows = async (
    name: string,
    suffix: string,
  ): Promise<Record<string, unknown>[]> => {
    step = name
    const response = await session.get<{
      meta?: { rc?: string }
      data?: Record<string, unknown>[]
    }>(`/proxy/network/api/s/default/${suffix}`)
    if (!Array.isArray(response?.data) || response.meta?.rc !== "ok") {
      throw new Unproven(`The router ${name} reply is incomplete`)
    }
    return response.data
  }
  const settings = await rows("settings", "get/setting")
  // UPnP is part of `usg`; a row of its own is read when there is one.
  if (
    settings.filter((row) => row.key === "upnp").length > 1 ||
    settings.filter((row) => row.key === "usg").length !== 1
  ) {
    throw new Unproven("Dynamic forwarding settings are incomplete")
  }
  const forwarding = [
    "upnp_enabled",
    "upnp_nat_pmp_enabled",
    "natpmp_enabled",
    "nat_pmp_enabled",
  ]
  const reported = (row: Record<string, unknown>, keys: string[]) =>
    keys.filter((key) => key in row).map((key) => row[key])
  // Every row's flags count, so that none can contradict `usg` unseen.
  const dynamicSettings = settings.flatMap((row) => {
    // `usg` must say both are off: a flag it leaves out is not an off one.
    if (row.key === "usg") {
      return [
        row.upnp_enabled,
        row.upnp_nat_pmp_enabled,
        ...reported(row, forwarding),
      ]
    }
    if (row.key === "upnp") {
      const own = reported(row, [...forwarding, "enabled"])
      return reported(row, ["upnp_enabled", "enabled"]).length
        ? own
        : [...own, undefined]
    }
    return reported(row, forwarding)
  })
  if (
    dynamicSettings.length === 0 ||
    dynamicSettings.some((value) => value !== false)
  ) {
    throw new Unproven("Dynamic forwarding cannot be ruled out")
  }
  return {
    dynamic_forwards_excluded: true,
    networks: await rows("network list", "rest/networkconf"),
    forwards: await rows("forward list", "rest/portforward"),
    clients: await rows("client list", "stat/sta"),
    health: await rows("health", "stat/health"),
  }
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
    (session) => readSession(session, config),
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
