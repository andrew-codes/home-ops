// Runs the LogsQL rules of deployments/production/alerting/ps5-vmrules.yaml against
// a real VictoriaLogs for scripts/test-log-rules.sh. The log lines are the PS5
// bridge's own (tests/ps5-bridge-log.json), with the fields vlagent writes in
// production. Each query case runs in its own VictoriaLogs tenant, from 1 up.
// The last case drives a real vmalert, which reads tenant 0.
//   node log-rules.cjs <victorialogs url> <rule group as json> <vmalert url>
//
// Intent: "A lost PlayStation sign-in on the PS5 bridge raises an alert within a
// day, and the alert says how to renew the token; it reads the bridge's log line
// 'Activity for this account will not be tracked'." The query cases check what
// each expression returns at each moment; the `for:` and `keep_firing_for:`
// timers are vmalert's, which the vmalert case runs.
const fs = require("fs")
const path = require("path")

const [url, groupFile, vmalertUrl] = process.argv.slice(2)
const group = JSON.parse(fs.readFileSync(groupFile, "utf8"))
const ruleOf = (alert) => group.rules.find((rule) => rule.alert === alert)
const LOST = ruleOf("PlayStationSignInLost").expr
const FAILING = ruleOf("PlayStationSignInFailing").expr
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
    .map((record) => JSON.stringify(record))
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

// The rule, as a sentence: the alert names exactly the accounts that PlayStation
// refused at the newest start that reached a sign-in result, while that start is
// within the last 14 days. A start that crashed before its sign-in has no result.
// Worked out from the outcomes of the starts a moment follows, not from the logs.
const lostAfter = (outcomes) => {
  const result = [...outcomes].reverse().find((outcome) => outcome !== "crash")
  return result === undefined
    ? []
    : ACCOUNTS.filter((account) => result[account] === "lost").map(
        (account) => `account=${account}=1`,
      )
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
// before the first start; half a second after each start, when only its first
// line is logged; 4 seconds (once both sign-ins are logged) and 30 minutes after
// each; and 13 and 15 days after the last, when the 14 days hold every start and
// then none.
const lostCases = async () => {
  let cases = 0
  for (const length of [1, 2, 3]) {
    for (const sequence of sequences(length)) {
      cases += 1
      const tenant = (nextTenant += 1)
      const starts = sequence.map((_, i) => T0 + i * 60 * MINUTE)
      await ingest(
        tenant,
        starts.map((at, i) => start(at, sequence[i])),
      )
      const last = starts[starts.length - 1]
      const moments = [
        [T0 - MINUTE, []],
        ...starts.flatMap((at, i) => [
          [at + SECOND / 2, lostAfter(sequence.slice(0, i))],
          [at + 4 * SECOND, lostAfter(sequence.slice(0, i + 1))],
          [at + 30 * MINUTE, lostAfter(sequence.slice(0, i + 1))],
        ]),
        [last + 13 * DAY, lostAfter(sequence)],
        [last + 15 * DAY, []],
      ]
      for (const [at, wanted] of moments)
        expectRows(
          `PlayStationSignInLost after ${describe(sequence)}, at ${iso(at)}`,
          await evaluate(tenant, LOST, at),
          wanted,
        )
    }
  }
  return cases
}

// PlayStationSignInFailing, as a sentence: the expression returns a row at an
// evaluation exactly when the running bridge's sign-in was refused at a poll in
// the 5 minutes before it, valued at the number of those polls, so vmalert's
// `for: 1h` fires when the refused polls go on for more than 55 minutes after the
// first evaluation that saw one, and never when they stop sooner.
const FAILING_FOR = (() => {
  const [, n, unit] = /^(\d+)([smh])$/.exec(
    ruleOf("PlayStationSignInFailing").for,
  )
  return Number(n) * { s: SECOND, m: MINUTE, h: 60 * MINUTE }[unit]
})()
const POLL_INTERVALS = [MINUTE, 5 * SECOND]
// Not multiples of 5 seconds, so no poll falls on an evaluation or 5 minutes
// before one, where the expected row would hang on how _time:5m rounds.
const PHASES = [2 * SECOND, 32 * SECOND, 57 * SECOND]

const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next
      next += 1
      results[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  return results
}

// Every failure of 1 to 90 minutes, with polls every minute and every 5
// seconds, each length read at one of three phases between the evaluations,
// at every evaluation from 6 minutes before the first refused poll to 10
// minutes after the last.
const failingBoundedCases = async () => {
  let cases = 0
  const signedIn = { [ACCOUNTS[0]]: "signedIn", [ACCOUNTS[1]]: "signedIn" }
  for (const interval of POLL_INTERVALS) {
    for (let length = 1; length <= 90; length += 1) {
      cases += 1
      const tenant = (nextTenant += 1)
      const phase = PHASES[length % PHASES.length]
      const c = start(T0, signedIn)
      const first = T0 + 10 * MINUTE
      const polls = []
      for (let at = first; at < first + length * MINUTE; at += interval)
        polls.push(at)
      for (const at of polls) log(c, at, "runningSignInRefused")
      await ingest(tenant, [c])
      const last = polls[polls.length - 1]
      const evaluations = []
      for (
        let at = first + phase - 6 * MINUTE;
        at <= last + 10 * MINUTE;
        at += MINUTE
      )
        evaluations.push(at)
      const got = await mapLimit(evaluations, 16, (at) =>
        evaluate(tenant, FAILING, at),
      )
      const name = `PlayStationSignInFailing after a ${length} minute failure with a poll every ${interval / SECOND} seconds`
      const wrong = []
      evaluations.forEach((at, i) => {
        checks += 1
        const refused = polls.filter((p) => p > at - 5 * MINUTE && p <= at)
        const wanted = refused.length > 0 ? [`=${refused.length}`] : []
        if (JSON.stringify(got[i]) !== JSON.stringify(wanted))
          wrong.push(
            `at ${iso(at)} got ${JSON.stringify(got[i])}, want ${JSON.stringify(wanted)}`,
          )
      })
      if (wrong.length > 0)
        failures.push(
          `${name}: ${wrong.length} of ${evaluations.length} evaluations wrong, ${wrong.slice(0, 2).join("; ")}`,
        )
      // vmalert fires once an unbroken run of rows has lasted the rule's `for:`.
      let runFrom
      let fires = false
      evaluations.forEach((at, i) => {
        if (got[i].length === 0) runFrom = undefined
        else {
          runFrom ??= at
          if (at - runFrom >= FAILING_FOR) fires = true
        }
      })
      expectRows(
        `${name}, read at ${phase / SECOND} seconds past the minute`,
        [fires ? "fires" : "quiet"],
        [last - first >= 55 * MINUTE + phase ? "fires" : "quiet"],
      )
    }
  }
  return cases
}

// PlayStationSignInFailing: typed cases of starts and restarts.
const failingCases = async () => {
  const signedIn = { [ACCOUNTS[0]]: "signedIn", [ACCOUNTS[1]]: "signedIn" }
  const firstLost = { [ACCOUNTS[0]]: "lost", [ACCOUNTS[1]]: "signedIn" }
  // The evaluations, a minute apart, from `from` to `to`, that return a row.
  const rowsBetween = async (tenant, from, to) => {
    const rows = []
    for (let at = from; at <= to; at += MINUTE) {
      checks += 1
      if ((await evaluate(tenant, FAILING, at)).length > 0) rows.push(at)
    }
    return rows
  }

  // A start that PlayStation refuses for one account logs the line once.
  {
    const tenant = (nextTenant += 1)
    await ingest(tenant, [start(T0, firstLost)])
    expectRows(
      "PlayStationSignInFailing a minute after a failed start",
      await evaluate(tenant, FAILING, T0 + MINUTE),
      [],
    )
  }

  // A start refused for one account every 5 minutes for 90 minutes, as a crash
  // loop after the refusal would log, never adds up to a row.
  {
    const tenant = (nextTenant += 1)
    const starts = []
    for (let k = 0; k < 18; k += 1)
      starts.push(start(T0 + k * 5 * MINUTE, firstLost))
    await ingest(tenant, starts)
    const rows = await rowsBetween(tenant, T0, T0 + 95 * MINUTE)
    expectRows(
      "PlayStationSignInFailing evaluations with a row during 18 refused starts",
      rows.map(iso),
      [],
    )
  }

  // A start refused for one account, then the other account refused at every
  // poll from a minute later: only the polls count.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, firstLost)
    for (let k = 1; k <= 10; k += 1)
      log(c, T0 + k * MINUTE, "runningSignInRefused")
    await ingest(tenant, [c])
    // The start's refusal and the polls at T0 + 1 to 4 minutes fall in the 5 minutes.
    expectRows(
      "PlayStationSignInFailing 4.5 minutes after a refused start, with 4 refused polls",
      await evaluate(tenant, FAILING, T0 + 4 * MINUTE + 30 * SECOND),
      ["=4"],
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
    // The refused sign-ins at T0 + 46 to 49 minutes fall in the last 5 minutes.
    expectRows(
      "PlayStationSignInFailing just before the restart",
      await evaluate(tenant, FAILING, restart - SECOND),
      ["=4"],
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// PlayStationSignInLost in a real vmalert, which test-log-rules.sh gives the rule
// with its minutes read as seconds (interval 1s, keep_firing_for in seconds), on
// log lines dated now: a start that PlayStation refused fires it, restarts that
// crash before their sign-in for 3 times keep_firing_for keep it firing since the
// refused start, and a start that signs in resolves it.
const vmalertCase = async () => {
  const rule = async () => {
    const res = await fetch(`${vmalertUrl}/api/v1/rules`)
    const groups = (await res.json()).data.groups
    return groups
      .flatMap((g) => g.rules)
      .find((r) => r.name === "PlayStationSignInLost")
  }
  const alerts = async () => {
    const res = await fetch(`${vmalertUrl}/api/v1/alerts`)
    return (await res.json()).data.alerts.filter(
      (a) => a.name === "PlayStationSignInLost",
    )
  }
  const waitFor = async (what, ok, timeout) => {
    checks += 1
    const end = Date.now() + timeout
    for (;;) {
      const got = await alerts()
      if (ok(got)) return got
      if (Date.now() > end) {
        failures.push(`vmalert: ${what}, got ${JSON.stringify(got)}`)
        return undefined
      }
      await sleep(250)
    }
  }
  for (let tries = 0; !(await rule())?.lastEvaluation?.startsWith("2"); ) {
    tries += 1
    if (tries > 120) throw new Error("vmalert never evaluated the rule")
    await sleep(250)
  }
  const keepFiring = (await rule()).keep_firing_for * SECOND
  const lostFirst = ([a, ...rest]) =>
    rest.length === 0 &&
    a?.state === "firing" &&
    a.labels.account === ACCOUNTS[0]

  const refused = start(Date.now(), {
    [ACCOUNTS[0]]: "lost",
    [ACCOUNTS[1]]: "signedIn",
  })
  await ingest(0, [refused])
  const fired = await waitFor(
    `a start that PlayStation refused for ${ACCOUNTS[0]} fires the alert for it alone`,
    lostFirst,
    30 * SECOND,
  )
  if (fired === undefined) return
  const { activeAt } = fired[0]
  // The refused start's last lines are dated a few seconds ahead; the restarts
  // must come after them to be the newest container.
  const lastLine = Math.max(...refused.records.map((r) => Date.parse(r._time)))
  await sleep(lastLine + SECOND - Date.now())

  const loopEnd = Date.now() + 3 * keepFiring
  let readings = 0
  const wrong = []
  for (let crashAt = 0; Date.now() < loopEnd; ) {
    if (Date.now() >= crashAt) {
      await ingest(0, [start(Date.now(), "crash")])
      crashAt = Date.now() + keepFiring / 2
    }
    const got = await alerts()
    readings += 1
    if (!(lostFirst(got) && got[0].activeAt === activeAt))
      wrong.push(JSON.stringify(got))
    await sleep(250)
  }
  checks += 1
  if (wrong.length > 0 || readings < 10)
    failures.push(
      `vmalert: ${wrong.length} of ${readings} readings during restarts that crashed before their sign-in did not show the alert firing since ${activeAt}: ${wrong.slice(0, 3).join(" ")}`,
    )

  await ingest(0, [
    start(Date.now(), { [ACCOUNTS[0]]: "signedIn", [ACCOUNTS[1]]: "signedIn" }),
  ])
  await waitFor(
    "a start that signs in resolves the alert",
    (got) => got.length === 0,
    keepFiring + 30 * SECOND,
  )
  checks += 1
  const { lastError } = await rule()
  if (lastError) failures.push(`vmalert: the rule's last error: ${lastError}`)
}

const main = async () => {
  const cases = await lostCases()
  const failingLengths = await failingBoundedCases()
  await failingCases()
  await vmalertCase()
  if (failures.length > 0) {
    console.error(`FAIL: ${failures.length} of ${checks} checks`)
    // The first and the last failures: the vmalert case runs last.
    const shown =
      failures.length > 20
        ? [...failures.slice(0, 10), "...", ...failures.slice(-10)]
        : failures
    for (const failure of shown) console.error(`  ${failure}`)
    process.exit(1)
  }
  console.log(
    `PlayStationSignInLost: ${cases} sequences of 1 to 3 starts read at every moment as the rule says, and in vmalert a refused start fires it, restarts that crash before their sign-in keep it and a start that signs in resolves it; PlayStationSignInFailing: ${failingLengths} failures of 1 to 90 minutes have a row at every evaluation up to 5 minutes after their last refused poll and fire only past 55 minutes, refused starts give none (${checks} checks)`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
