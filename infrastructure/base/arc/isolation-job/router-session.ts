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
  /** Judge every rule instead of stopping at the first. */
  survey?: boolean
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

type Row = Record<string, unknown>

const readRows = async (
  session: UnifiSession,
  name: string,
  suffix: string,
): Promise<Row[]> => {
  step = name
  const response = await session.get<{ meta?: { rc?: string }; data?: Row[] }>(
    `/proxy/network/api/s/default/${suffix}`,
  )
  if (!Array.isArray(response?.data) || response.meta?.rc !== "ok") {
    throw new Unproven(`The router ${name} reply is incomplete`)
  }
  return response.data
}

// UPnP is part of `usg`; a row of its own is read when there is one.
const settingsRowsRule = (settings: Row[]) => {
  if (
    settings.filter((row) => row.key === "upnp").length > 1 ||
    settings.filter((row) => row.key === "usg").length !== 1
  ) {
    throw new Unproven("Dynamic forwarding settings are incomplete")
  }
}

const forwardingRule = (settings: Row[]) => {
  const forwarding = [
    "upnp_enabled",
    "upnp_nat_pmp_enabled",
    "natpmp_enabled",
    "nat_pmp_enabled",
  ]
  const reported = (row: Row, keys: string[]) =>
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
}

const COLLECTIONS = [
  ["networks", "network list", "rest/networkconf"],
  ["forwards", "forward list", "rest/portforward"],
  ["clients", "client list", "stat/sta"],
  ["health", "health", "stat/health"],
] as const

type CollectionKey = (typeof COLLECTIONS)[number][0]

export async function readSession(session: UnifiSession, config: RouterConfig) {
  await planRule(session, config)
  await verificationRule(session, config)
  const settings = await readRows(session, "settings", "get/setting")
  settingsRowsRule(settings)
  forwardingRule(settings)
  const collections = {} as Record<CollectionKey, Row[]>
  for (const [key, name, suffix] of COLLECTIONS) {
    collections[key] = await readRows(session, name, suffix)
  }
  return { dynamic_forwards_excluded: true, ...collections }
}

type Verdict = "accepted" | "refused" | "missing"

/** The settings fields the rules above read, as [rows with this key, field]. */
const SETTINGS_FIELDS = [
  ["usg", "upnp_enabled"],
  ["usg", "upnp_nat_pmp_enabled"],
  ["usg", "natpmp_enabled"],
  ["usg", "nat_pmp_enabled"],
  ["upnp", "upnp_enabled"],
  ["upnp", "enabled"],
] as const

/**
 * `readSession` with every rule judged, also after one refuses. It answers with
 * fixed names and verdicts, and with the collections for the job's own rules.
 * No settings value leaves it: those rows hold passwords.
 */
export async function surveySession(
  session: UnifiSession,
  config: RouterConfig,
) {
  const rules: [string, Verdict][] = []
  const judge = async (name: string, rule: () => unknown) => {
    try {
      await rule()
      rules.push([name, "accepted"])
      return true
    } catch {
      rules.push([name, "refused"])
      return false
    }
  }
  await judge("router plan has nothing to change", () =>
    planRule(session, config),
  )
  await judge("router verification passes", () =>
    verificationRule(session, config),
  )

  let settings: Row[] | undefined
  await judge("settings reply is complete", async () => {
    settings = await readRows(session, "settings", "get/setting")
  })
  const present: [string, string][] = []
  const rowsOf = (key: string) =>
    (settings ?? []).filter((row) => row.key === key)
  for (const key of ["usg", "upnp"]) {
    present.push([
      `settings ${key} row`,
      rowsOf(key).length ? "present" : "missing",
    ])
  }
  for (const [key, field] of SETTINGS_FIELDS) {
    const held = rowsOf(key).filter((row) => field in row).length
    present.push([`settings ${key}.${field}`, held ? "present" : "missing"])
  }
  const usg = rowsOf("usg")
  if (usg.length === 0) {
    rules.push(["settings rows are the expected ones", "missing"])
    rules.push(["UPnP and NAT-PMP are off", "missing"])
  } else {
    await judge("settings rows are the expected ones", () =>
      settingsRowsRule(settings as Row[]),
    )
    const off = await judge("UPnP and NAT-PMP are off", () =>
      forwardingRule(settings as Row[]),
    )
    const absent = usg.some(
      (row) => !("upnp_enabled" in row) || !("upnp_nat_pmp_enabled" in row),
    )
    if (!off && absent) {
      rules[rules.length - 1] = ["UPnP and NAT-PMP are off", "missing"]
    }
  }

  const collections: Record<string, Row[] | null> = {}
  for (const [key, name, suffix] of COLLECTIONS) {
    collections[key] = null
    await judge(`${name} reply is complete`, async () => {
      collections[key] = await readRows(session, name, suffix)
    })
  }
  return { rules, present, ...collections }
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
    (session): Promise<object> =>
      config.survey
        ? surveySession(session, config)
        : readSession(session, config),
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
