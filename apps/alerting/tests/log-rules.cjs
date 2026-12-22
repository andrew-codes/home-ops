// Runs the LogsQL rules of deployments/production/alerting/ps5-vmrules.yaml against
// a real VictoriaLogs for scripts/test-log-rules.sh. The log lines are the PS5
// bridge's own (tests/ps5-bridge-log.json), with the fields vlagent writes in
// production. Each case runs in its own VictoriaLogs tenant.
//   node log-rules.cjs <victorialogs url> <rule group as json>
//
// Intent: "A lost PlayStation sign-in on the PS5 bridge raises an alert within a
// day, and the alert says how to renew the token; it reads the bridge's log line
// 'Activity for this account will not be tracked'." The `for:` and
// `keep_firing_for:` timers are vmalert's, so these tests check what the
// expression returns at each moment; vmalert loads the same group in the script.
const fs = require("fs")
const path = require("path")

const [url, groupFile] = process.argv.slice(2)
const group = JSON.parse(fs.readFileSync(groupFile, "utf8"))
const exprOf = (alert) => group.rules.find((rule) => rule.alert === alert).expr
const LOST = exprOf("PlayStationSignInLost")
const FAILING = exprOf("PlayStationSignInFailing")
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, "ps5-bridge-log.json"), "utf8"),
)

const SECOND = 1000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE
// Any fixed day in the past works: the test's VictoriaLogs keeps 100 years
// (-retentionPeriod=100y), and the reads 15 days later need no clock.
const T0 = Date.parse("2026-11-02T08:00:00Z")
const ACCOUNTS = ["ExampleGamer", "OtherGamer"]
const ACCOUNT_ID = "1000000000000000001"

let nextTenant = 0
let nextContainer = 0
const failures = []
let checks = 0

const iso = (ms) => new Date(ms).toISOString()

// One bridge container: the lines of the blocks given, from its start time on.
const container = () => {
  nextContainer += 1
  const n = nextContainer
  return {
    id: "containerd://" + n.toString(16).padStart(64, "0"),
    pod: `ps5-7c8567674c-${String(n).padStart(5, "0")}`,
    records: [],
  }
}
const log = (c, at, block, account) => {
  for (const [offset, text] of fixture[block].lines) {
    const time = at + offset
    c.records.push({
      _time: iso(time),
      _msg: text
        .replaceAll("{time}", iso(time))
        .replaceAll("{account}", account ?? "")
        .replaceAll("{accountId}", ACCOUNT_ID),
      "kubernetes.pod_namespace": "default",
      "kubernetes.pod_name": c.pod,
      "kubernetes.container_name": "ps5",
      "kubernetes.container_id": c.id,
      "kubernetes.pod_labels.app": "ps5",
      output_stream: "stderr",
      time,
      block,
      account,
    })
  }
}
// A start as production logs it: the first line, then each account's sign-in in
// order, then the MQTT and web server lines. outcome is "crash" or one of
// "signedIn" and "lost" per account.
const start = (at, outcome) => {
  const c = container()
  log(c, at, "starting")
  if (outcome === "crash") {
    log(c, at, "crashedBeforeSignIn")
    return c
  }
  let offset = 0
  for (const account of ACCOUNTS) {
    offset += SECOND
    log(c, at + offset, outcome[account], account)
  }
  log(c, at + offset + SECOND, "afterSignIn")
  return c
}

const headers = (tenant) => ({ AccountID: String(tenant), ProjectID: "0" })

const ingest = async (tenant, containers) => {
  const body = containers
    .flatMap((c) => c.records)
    .map(({ time, block, account, ...record }) => JSON.stringify(record))
    .join("\n")
  const res = await fetch(
    `${url}/insert/jsonline?_stream_fields=kubernetes.container_name,kubernetes.pod_name,kubernetes.pod_namespace&_time_field=_time&_msg_field=_msg`,
    {
      method: "POST",
      headers: {
        ...headers(tenant),
        "Content-Type": "application/stream+json",
      },
      body,
    },
  )
  if (!res.ok) throw new Error(`ingest: ${res.status} ${await res.text()}`)
  await fetch(`${url}/internal/force_flush`, { method: "POST" })
}

// What vmalert reads at a moment: the rows of the stats query, as "labels=value".
const evaluate = async (tenant, query, at) => {
  const res = await fetch(`${url}/select/logsql/stats_query`, {
    method: "POST",
    headers: headers(tenant),
    body: new URLSearchParams({ query, time: iso(at) }),
  })
  const json = await res.json()
  if (json.status !== "success")
    throw new Error(`query failed: ${JSON.stringify(json)}`)
  return json.data.result
    .map(({ metric, value }) => {
      const { __name__, ...labels } = metric
      const named = Object.entries(labels)
        .map(([k, v]) => `${k}=${v}`)
        .join(",")
      return `${named}=${value[1]}`
    })
    .sort()
}

const expectRows = (name, got, want) => {
  checks += 1
  const g = JSON.stringify(got)
  const w = JSON.stringify([...want].sort())
  if (g !== w) failures.push(`${name}: got ${g}, want ${w}`)
}

// The rule, as a sentence: at any moment the alert names exactly the accounts
// whose sign-in the newest bridge container (the one with the latest line of the
// last 14 days) logged as lost, within those 14 days. Worked out here from the
// starts the case made, not from the query.
const lostWanted = (containers, at) => {
  const inWindow = (r) => r.time > at - 14 * DAY && r.time <= at
  const lines = containers.flatMap((c) => c.records).filter(inWindow)
  if (lines.length === 0) return []
  const newest = lines.reduce((a, b) => (b.time > a.time ? b : a))
  return lines
    .filter(
      (r) =>
        r["kubernetes.container_id"] === newest["kubernetes.container_id"] &&
        r.block === "lost" &&
        /retrieval failed/.test(r._msg),
    )
    .map((r) => `account=${r.account}=1`)
}

// Every way a start can end: a crash before any sign-in, or each of the two
// accounts signed in or lost.
const OUTCOMES = [
  "crash",
  ...["signedIn", "lost"].flatMap((first) =>
    ["signedIn", "lost"].map((second) => ({
      [ACCOUNTS[0]]: first,
      [ACCOUNTS[1]]: second,
    })),
  ),
]
const sequences = (length) =>
  length === 0
    ? [[]]
    : sequences(length - 1).flatMap((done) =>
        OUTCOMES.map((outcome) => [...done, outcome]),
      )
const describe = (sequence) =>
  sequence
    .map((o) =>
      o === "crash" ? "crash" : ACCOUNTS.map((a) => `${a}:${o[a]}`).join("+"),
    )
    .join(" then ")

// PlayStationSignInLost: every sequence of 1 to 3 starts, an hour apart, read
// before the first start, 4 seconds (once both sign-ins are logged) and 30
// minutes after each, and 13 and 15 days after the last.
const lostCases = async () => {
  let cases = 0
  for (const length of [1, 2, 3]) {
    for (const sequence of sequences(length)) {
      cases += 1
      const tenant = (nextTenant += 1)
      const starts = sequence.map((outcome, i) => [
        T0 + i * 60 * MINUTE,
        outcome,
      ])
      const containers = starts.map(([at, outcome]) => start(at, outcome))
      await ingest(tenant, containers)
      const last = starts[starts.length - 1][0]
      const moments = [
        T0 - MINUTE,
        ...starts.flatMap(([at]) => [
          at + 2 * SECOND + ACCOUNTS.length * SECOND,
          at + 30 * MINUTE,
        ]),
        last + 13 * DAY,
        last + 15 * DAY,
      ]
      for (const at of moments)
        expectRows(
          `PlayStationSignInLost after ${describe(sequence)}, at ${iso(at)}`,
          await evaluate(tenant, LOST, at),
          lostWanted(containers, at),
        )
    }
  }
  return cases
}

// PlayStationSignInFailing: typed cases. The expression must return a row at every
// evaluation of an hour of refused sign-ins, so vmalert's `for: 1h` can pass, and
// no row once 30 minutes pass without one, so a failed start or a short failure
// cannot.
const failingCases = async () => {
  const signedIn = { [ACCOUNTS[0]]: "signedIn", [ACCOUNTS[1]]: "signedIn" }

  // A running bridge whose sign-in PlayStation refuses at every poll, once a
  // minute, for 90 minutes from 10 minutes after the start.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    const first = T0 + 10 * MINUTE
    for (let k = 0; k < 90; k += 1)
      log(c, first + k * MINUTE, "runningSignInRefused")
    await ingest(tenant, [c])
    const lastFailure = first + 89 * MINUTE
    let gaps = 0
    for (
      let at = first + 30 * SECOND;
      at <= lastFailure + 29 * MINUTE;
      at += MINUTE
    ) {
      checks += 1
      if ((await evaluate(tenant, FAILING, at)).length !== 1) gaps += 1
    }
    if (gaps > 0)
      failures.push(
        `PlayStationSignInFailing: ${gaps} evaluations without a row during 90 minutes of refused sign-ins`,
      )
    // 30 polls fall in (first + 15.5 min, first + 45.5 min].
    expectRows(
      "PlayStationSignInFailing 45 minutes into the failure",
      await evaluate(tenant, FAILING, first + 45 * MINUTE + 30 * SECOND),
      ["=30"],
    )
    expectRows(
      "PlayStationSignInFailing 31 minutes after the last refused sign-in",
      await evaluate(tenant, FAILING, lastFailure + 31 * MINUTE),
      [],
    )
  }

  // A start that PlayStation refuses for one account logs the line once.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, { [ACCOUNTS[0]]: "lost", [ACCOUNTS[1]]: "signedIn" })
    await ingest(tenant, [c])
    expectRows(
      "PlayStationSignInFailing a minute after a failed start",
      await evaluate(tenant, FAILING, T0 + MINUTE),
      ["=1"],
    )
    expectRows(
      "PlayStationSignInFailing 31 minutes after a failed start",
      await evaluate(tenant, FAILING, T0 + 31 * MINUTE),
      [],
    )
  }

  // A restart after 40 minutes of refused sign-ins starts from nothing.
  {
    const tenant = (nextTenant += 1)
    const old = start(T0, signedIn)
    for (let k = 0; k < 40; k += 1)
      log(old, T0 + 10 * MINUTE + k * MINUTE, "runningSignInRefused")
    const restart = T0 + 51 * MINUTE
    const fresh = start(restart, signedIn)
    await ingest(tenant, [old, fresh])
    // The 29 refused sign-ins from T0 + 21 to T0 + 49 minutes fall in the last 30 minutes.
    expectRows(
      "PlayStationSignInFailing just before the restart",
      await evaluate(tenant, FAILING, restart - SECOND),
      ["=29"],
    )
    expectRows(
      "PlayStationSignInFailing a minute after a restart that signed in",
      await evaluate(tenant, FAILING, restart + MINUTE),
      [],
    )
  }

  // A bridge that signs in returns no row, not a row of 0.
  {
    const tenant = (nextTenant += 1)
    await ingest(tenant, [start(T0, signedIn)])
    expectRows(
      "PlayStationSignInFailing while signed in",
      await evaluate(tenant, FAILING, T0 + 5 * MINUTE),
      [],
    )
  }
}

const main = async () => {
  const cases = await lostCases()
  await failingCases()
  if (failures.length > 0) {
    console.error(`FAIL: ${failures.length} of ${checks} checks`)
    for (const failure of failures.slice(0, 20)) console.error(`  ${failure}`)
    process.exit(1)
  }
  console.log(
    `PlayStationSignInLost: ${cases} sequences of 1 to 3 starts read at every moment as the rule says; PlayStationSignInFailing: an hour of refused sign-ins keeps a row, a failed start, a restart and a signed-in bridge do not (${checks} checks)`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
