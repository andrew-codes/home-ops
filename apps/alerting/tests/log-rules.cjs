// Runs the LogsQL rules of deployments/production/alerting/ps5-vmrules.yaml against
// a real VictoriaLogs for scripts/test-log-rules.sh. The log lines are the PS5
// bridge's own (tests/ps5-bridge-log.json), with the fields vlagent writes in
// production. Each query case runs in its own VictoriaLogs tenant, from 1 up.
// The last case drives a real vmalert, which reads tenant 0.
//   node log-rules.cjs <victorialogs url> <rule group as json> <vmalert url>
//
// Intent: "A lost PlayStation sign-in on the PS5 bridge raises an alert within a
// day, and the alert says how to renew the token; it reads the bridge's log line
// 'Activity for this account will not be tracked'." The captain's choice for the
// running bridge: keep the one-hour target and check for recovery. The query
// cases check what each expression returns at each moment; the vmalert case runs
// PlayStationSignInLost's alert state.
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
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// Any fixed day in the past works: the test's VictoriaLogs keeps 100 years
// (-retentionPeriod=100y), and the reads 15 days later need no clock.
const T0 = Date.parse("2026-11-02T08:00:00Z")
const ACCOUNTS = ["ExampleGamer", "OtherGamer"]
const ACCOUNT_IDS = {
  ExampleGamer: "1000000000000000001",
  OtherGamer: "1000000000000000002",
}
// The bridge polls its accounts one after the other, about this far apart.
const BETWEEN_ACCOUNTS = 150

let nextTenant = 0
let nextContainer = 0
const failures = []
let checks = 0

const iso = (ms) => new Date(ms).toISOString()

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

// One bridge container, with the lines of the blocks logged in it.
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
        .replaceAll("{accountId}", ACCOUNT_IDS[account] ?? ""),
      "kubernetes.pod_namespace": "default",
      "kubernetes.pod_name": c.pod,
      "kubernetes.container_name": "ps5",
      "kubernetes.container_id": c.id,
      "kubernetes.pod_labels.app": "ps5",
      output_stream: "stderr",
    })
  }
}
// A start as production logs it: the first line, then each account's sign-in a
// second apart, then the MQTT and web server lines. outcome is "crash" (before
// any sign-in), "stalled" (the first account's token written, by a sign-in that
// finished or by the provisional write before the profile lookup, then
// nothing), "stalledAfterRefusal" (the first account refused, then nothing), or
// one of "signedIn" and "lost" per account for a start that finishes.
const start = (at, outcome) => {
  const c = container()
  log(c, at, "starting")
  if (outcome === "crash") log(c, at, "crashedBeforeSignIn")
  else if (outcome === "stalled") log(c, at + SECOND, "signedIn", ACCOUNTS[0])
  else if (outcome === "stalledAfterRefusal")
    log(c, at + SECOND, "lost", ACCOUNTS[0])
  else {
    ACCOUNTS.forEach((account, i) =>
      log(c, at + (i + 1) * SECOND, outcome[account], account),
    )
    log(c, at + (ACCOUNTS.length + 1) * SECOND, "afterSignIn")
  }
  return c
}
const finishes = (outcome) => typeof outcome === "object"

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
// refused at the newest start that finished its sign-ins, while that start is
// within the last 14 days. A start that crashed or stalled before it finished
// has no say, whatever it logged before.
// Worked out from the outcomes of the starts a moment follows, not from the logs.
const lostAfter = (outcomes) => {
  const result = [...outcomes].reverse().find(finishes)
  return result === undefined
    ? []
    : ACCOUNTS.filter((account) => result[account] === "lost").map(
        (account) => `account=${account}=1`,
      )
}

// Every way a start can end: a crash before any sign-in, a stall after the first
// account's token write or refusal, or each of the two accounts signed in or lost.
const OUTCOMES = [
  "crash",
  "stalled",
  "stalledAfterRefusal",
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
      finishes(o) ? ACCOUNTS.map((a) => `${a}:${o[a]}`).join("+") : o,
    )
    .join(" then ")

// PlayStationSignInLost: every sequence of 1 to 3 starts, an hour apart, read
// before the first start; half a second after each start, when only its first
// line is logged; 1.5 seconds after, when only the first account's result is;
// 4 seconds (once the start logged all it logs) and 30 minutes after each; and
// 13 and 15 days after the last, when the 14 days hold every start and then none.
const lostCases = async () => {
  let cases = 0
  for (const length of [1, 2, 3]) {
    for (const sequence of sequences(length)) {
      cases += 1
      const tenant = (nextTenant += 1)
      const starts = sequence.map((_, i) => T0 + i * HOUR)
      await ingest(
        tenant,
        starts.map((at, i) => start(at, sequence[i])),
      )
      const last = starts[starts.length - 1]
      const moments = [
        [T0 - MINUTE, []],
        ...starts.flatMap((at, i) => [
          [at + SECOND / 2, lostAfter(sequence.slice(0, i))],
          [at + 1.5 * SECOND, lostAfter(sequence.slice(0, i))],
          [at + 4 * SECOND, lostAfter(sequence.slice(0, i + 1))],
          [at + 30 * MINUTE, lostAfter(sequence.slice(0, i + 1))],
        ]),
        [last + 13 * DAY, lostAfter(sequence)],
        [last + 15 * DAY, []],
      ]
      const got = await mapLimit(moments, 16, ([at]) =>
        evaluate(tenant, LOST, at),
      )
      moments.forEach(([at, wanted], i) =>
        expectRows(
          `PlayStationSignInLost after ${describe(sequence)}, at ${iso(at)}`,
          got[i],
          wanted,
        ),
      )
    }
  }
  return cases
}

// PlayStationSignInFailing, as a sentence: the expression returns a row for an
// account exactly when its newest poll in the last 5 minutes failed with a
// refused sign-in, valued at its failed polls in those 5 minutes, so vmalert's
// `for:` fires only when the sign-in is still failing an hour after the first
// evaluation that saw it fail, and never after the first good poll.
const FAILING_FOR = (() => {
  const [, n, unit] = /^(\d+)([smh])$/.exec(
    ruleOf("PlayStationSignInFailing").for,
  )
  return Number(n) * { s: SECOND, m: MINUTE, h: HOUR }[unit]
})()
const POLL_INTERVALS = [MINUTE, 5 * SECOND]
// Polls come 4 seconds past a multiple of 5 seconds (and 150 ms later for the
// second account), evaluations 2 seconds past, so no poll falls on an
// evaluation or 5 minutes before one, where the expected row would hang on how
// _time:5m treats its edges.
const PHASES = [2 * SECOND, 32 * SECOND, 57 * SECOND]
const signedIn = { [ACCOUNTS[0]]: "signedIn", [ACCOUNTS[1]]: "signedIn" }
const firstLost = { [ACCOUNTS[0]]: "lost", [ACCOUNTS[1]]: "signedIn" }
// After start(at, ...), the accounts that signed in are polled from here on.
const POLLS_FROM = 4 * SECOND

// Polls the accounts at every `interval` in [from, to), each with the block
// blockOf(account, at) names, or none when it names none.
const poll = (c, from, to, interval, blockOf) => {
  for (let at = from; at < to; at += interval)
    ACCOUNTS.forEach((account, i) => {
      const block = blockOf(account, at)
      if (block !== undefined) log(c, at + i * BETWEEN_ACCOUNTS, block, account)
    })
}
const rowsAt = async (tenant, evaluations) => {
  checks += evaluations.length
  return mapLimit(evaluations, 16, (at) => evaluate(tenant, FAILING, at))
}

// Every failure of 1 to 90 minutes, with polls every minute and every 5
// seconds, of either account while the other signs in, each length read at one
// of three phases between the evaluations, at every evaluation from 6 minutes
// before the first refused poll to 10 minutes after the first good one.
const failingBoundedCases = async () => {
  let cases = 0
  for (const interval of POLL_INTERVALS) {
    for (let length = 1; length <= 90; length += 1) {
      cases += 1
      const tenant = (nextTenant += 1)
      const phase = PHASES[length % PHASES.length]
      const failing = ACCOUNTS[length % ACCOUNTS.length]
      const first = T0 + 10 * MINUTE
      const recovered = first + length * MINUTE
      const end = recovered + 11 * MINUTE
      const refusedAt = (at) => at >= first && at < recovered
      const c = start(T0, signedIn)
      poll(c, T0 + POLLS_FROM, end, interval, (account, at) =>
        account === failing && refusedAt(at)
          ? "runningSignInRefused"
          : "accountPolled",
      )
      await ingest(tenant, [c])
      const offset = ACCOUNTS.indexOf(failing) * BETWEEN_ACCOUNTS
      const polls = []
      for (let at = T0 + POLLS_FROM; at < end; at += interval)
        polls.push({ at: at + offset, refused: refusedAt(at) })
      const evaluations = []
      for (
        let at = first + phase - 6 * MINUTE;
        at <= recovered + 10 * MINUTE;
        at += MINUTE
      )
        evaluations.push(at)
      const got = await rowsAt(tenant, evaluations)
      const name = `PlayStationSignInFailing after a ${length} minute failure of ${failing} with a poll every ${interval / SECOND} seconds`
      const wrong = []
      evaluations.forEach((at, i) => {
        const inWindow = polls.filter(
          (p) => p.at > at - 5 * MINUTE && p.at <= at,
        )
        const newest = inWindow[inWindow.length - 1]
        const wanted = newest?.refused
          ? [
              `account_id=${ACCOUNT_IDS[failing]}=${inWindow.filter((p) => p.refused).length}`,
            ]
          : []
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
        [recovered - (first + phase) > HOUR ? "fires" : "quiet"],
      )
    }
  }
  return cases
}

// PlayStationSignInFailing: typed cases of starts, restarts and other errors.
const failingCases = async () => {
  const everyMinute = (from, to) => {
    const at = []
    for (let t = from; t <= to; t += MINUTE) at.push(t)
    return at
  }

  // A start refused for one account every 5 minutes for 90 minutes, as a crash
  // loop after the refusal would log, while the other account's polls sign in:
  // no row at any evaluation.
  {
    const tenant = (nextTenant += 1)
    const starts = []
    for (let k = 0; k < 18; k += 1) {
      const at = T0 + k * 5 * MINUTE
      const c = start(at, firstLost)
      poll(c, at + POLLS_FROM, at + 5 * MINUTE, MINUTE, (account) =>
        account === ACCOUNTS[1] ? "accountPolled" : undefined,
      )
      starts.push(c)
    }
    await ingest(tenant, starts)
    const evaluations = everyMinute(T0 + 30 * SECOND, T0 + 95 * MINUTE)
    const got = await rowsAt(tenant, evaluations)
    expectRows(
      "PlayStationSignInFailing evaluations with a row during 18 refused starts",
      evaluations.filter((_, i) => got[i].length > 0).map(iso),
      [],
    )
  }

  // A start refused for one account, then the other account's polls refused
  // from a minute later: a row for that account only, of its refused polls.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, firstLost)
    poll(c, T0 + POLLS_FROM, T0 + 11 * MINUTE, MINUTE, (account, at) => {
      if (account === ACCOUNTS[0]) return undefined
      return at >= T0 + MINUTE ? "runningSignInRefused" : "accountPolled"
    })
    await ingest(tenant, [c])
    // The good poll 4 seconds after the start, the refused ones 1 to 4 minutes after.
    expectRows(
      "PlayStationSignInFailing 4.5 minutes after a refused start, with 4 refused polls of the other account",
      await evaluate(tenant, FAILING, T0 + 4 * MINUTE + 30 * SECOND),
      [`account_id=${ACCOUNT_IDS[ACCOUNTS[1]]}=4`],
    )
  }

  // Both accounts refused at every poll: a row for each.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    poll(c, T0 + POLLS_FROM, T0 + 11 * MINUTE, MINUTE, (_, at) =>
      at >= T0 + MINUTE ? "runningSignInRefused" : "accountPolled",
    )
    await ingest(tenant, [c])
    expectRows(
      "PlayStationSignInFailing 10.5 minutes into the refused polls of both accounts",
      await evaluate(tenant, FAILING, T0 + 10 * MINUTE + 30 * SECOND),
      ACCOUNTS.map((account) => `account_id=${ACCOUNT_IDS[account]}=5`),
    )
  }

  // A restart after 40 minutes of refused polls starts from nothing.
  {
    const tenant = (nextTenant += 1)
    const old = start(T0, signedIn)
    const restart = T0 + 51 * MINUTE
    poll(old, T0 + POLLS_FROM, restart, MINUTE, (account, at) =>
      account === ACCOUNTS[0] && at >= T0 + 10 * MINUTE
        ? "runningSignInRefused"
        : "accountPolled",
    )
    const fresh = start(restart, signedIn)
    poll(
      fresh,
      restart + POLLS_FROM,
      restart + 5 * MINUTE,
      MINUTE,
      () => "accountPolled",
    )
    await ingest(tenant, [old, fresh])
    // The refused polls 46 to 50 minutes after the first start, each 4 seconds
    // past the minute, fall in the last 5 minutes.
    expectRows(
      "PlayStationSignInFailing just before the restart",
      await evaluate(tenant, FAILING, restart - SECOND),
      [`account_id=${ACCOUNT_IDS[ACCOUNTS[0]]}=5`],
    )
    expectRows(
      "PlayStationSignInFailing a minute after a restart that signed in",
      await evaluate(tenant, FAILING, restart + MINUTE),
      [],
    )
  }

  // Polls that PlayStation's presence service answers with an error, while no
  // sign-in is refused: no row.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    poll(c, T0 + POLLS_FROM, T0 + 20 * MINUTE, MINUTE, (account, at) =>
      account === ACCOUNTS[0] && at >= T0 + MINUTE
        ? "pollWithoutPresence"
        : "accountPolled",
    )
    await ingest(tenant, [c])
    const evaluations = everyMinute(T0 + 30 * SECOND, T0 + 20 * MINUTE)
    const got = await rowsAt(tenant, evaluations)
    expectRows(
      "PlayStationSignInFailing evaluations with a row during presence errors",
      evaluations.filter((_, i) => got[i].length > 0).map(iso),
      [],
    )
  }

  // A bridge whose polls sign in returns no row, not a row of 0.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    poll(c, T0 + POLLS_FROM, T0 + 10 * MINUTE, MINUTE, () => "accountPolled")
    await ingest(tenant, [c])
    expectRows(
      "PlayStationSignInFailing while signed in",
      await evaluate(tenant, FAILING, T0 + 5 * MINUTE + 30 * SECOND),
      [],
    )
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// PlayStationSignInLost in a real vmalert, which test-log-rules.sh gives the rule
// evaluated every second, on log lines dated now: a start that PlayStation
// refused fires it, restarts that crash or stall before they finish keep it
// firing since the refused start, and a start that signs in resolves it.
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
  for (let tries = 0; !(await rule())?.lastEvaluation?.startsWith("2");) {
    tries += 1
    if (tries > 120) throw new Error("vmalert never evaluated the rule")
    await sleep(250)
  }
  const lostFirst = ([a, ...rest]) =>
    rest.length === 0 &&
    a?.state === "firing" &&
    a.labels.account === ACCOUNTS[0]

  const refused = start(Date.now(), firstLost)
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

  // 15 evaluations, with a start that crashes or stalls every 2 seconds.
  const loopEnd = Date.now() + 15 * SECOND
  const unfinished = ["crash", "stalled"]
  let starts = 0
  let readings = 0
  const wrong = []
  for (let startAt = 0; Date.now() < loopEnd;) {
    if (Date.now() >= startAt) {
      await ingest(0, [start(Date.now(), unfinished[starts % 2])])
      starts += 1
      startAt = Date.now() + 2 * SECOND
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
      `vmalert: ${wrong.length} of ${readings} readings during ${starts} restarts that crashed or stalled before they finished did not show the alert firing since ${activeAt}: ${wrong.slice(0, 3).join(" ")}`,
    )

  await ingest(0, [start(Date.now(), signedIn)])
  await waitFor(
    "a start that signs in resolves the alert",
    (got) => got.length === 0,
    30 * SECOND,
  )
  checks += 1
  const { lastError } = await rule()
  if (lastError) failures.push(`vmalert: the rule's last error: ${lastError}`)
}

const main = async () => {
  const lostSequences = await lostCases()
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
    `PlayStationSignInLost: ${lostSequences} sequences of 1 to 3 starts read at every moment as the rule says, and in vmalert a refused start fires it, restarts that crash or stall keep it and a start that signs in resolves it; PlayStationSignInFailing: ${failingLengths} failures of 1 to 90 minutes have a row exactly until the first good poll and fire only when still failing an hour on, refused starts and presence errors give none (${checks} checks)`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
