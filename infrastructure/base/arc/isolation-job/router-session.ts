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
  if (!(await run("plan", deps)) || !output.includes("nothing to change")) {
    throw new Error("Router plan did not pass")
  }
  if (!(await run("verify", deps))) {
    throw new Error("Router verification did not pass")
  }

  const rows = async (suffix: string): Promise<Record<string, unknown>[]> => {
    const response = await session.get<{
      meta?: { rc?: string }
      data?: Record<string, unknown>[]
    }>(`/proxy/network/api/s/default/${suffix}`)
    if (!Array.isArray(response?.data) || response.meta?.rc !== "ok") {
      throw new Error("Router response is incomplete")
    }
    return response.data
  }
  const settings = await rows("get/setting")
  if (
    settings.filter((row) => row.key === "upnp").length !== 1 ||
    settings.filter((row) => row.key === "usg").length !== 1
  ) {
    throw new Error("Dynamic forwarding settings are incomplete")
  }
  const dynamicSettings = settings.flatMap((row) => {
    const natPmp = ["natpmp_enabled", "nat_pmp_enabled"]
      .filter((key) => key in row)
      .map((key) => row[key])
    if (row.key === "upnp") {
      const flags = ["upnp_enabled", "enabled"]
        .filter((key) => key in row)
        .map((key) => row[key])
      return [...natPmp, ...(flags.length ? flags : [undefined])]
    }
    if (row.key === "usg") return [...natPmp, row.upnp_enabled]
    return natPmp
  })
  if (
    dynamicSettings.length === 0 ||
    dynamicSettings.some((value) => value !== false)
  ) {
    throw new Error("Dynamic forwarding cannot be ruled out")
  }
  return {
    dynamic_forwards_excluded: true,
    networks: await rows("rest/networkconf"),
    forwards: await rows("rest/portforward"),
    clients: await rows("stat/sta"),
    health: await rows("stat/health"),
  }
}

export async function readRouter(config: RouterConfig, port = 443) {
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
    .catch(() => {
      process.stderr.write("Router reading is unproven.\n")
      process.exitCode = 1
    })
}
