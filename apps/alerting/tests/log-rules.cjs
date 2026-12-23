// Runs the LogsQL rules of deployments/production/alerting/ps5-vmrules.yaml against
// a real VictoriaLogs for scripts/test-log-rules.sh. The log lines are the PS5
// bridge's own (tests/ps5-bridge-log.json), with the fields vlagent writes in
// production. Each query case runs in its own VictoriaLogs tenant, from 1 up.
// The last cases drive a real vmalert, which reads tenant 0.
//   node log-rules.cjs <victorialogs url> <rule group as json> <vmalert url>
//
// Intent: "A lost PlayStation sign-in on the PS5 bridge raises an alert within a
// day, and the alert says how to renew the token; it reads the bridge's log line
// 'Activity for this account will not be tracked'." The captain's choices for the
// running bridge: keep the one-hour target and check for recovery, name an
// account only when the logs distinguish it, and keep one bridge warning when
// the accounts' messages overlap. The query cases check what each
// expression, and the query that names PlayStationSignInFailing's account,
// returns at each moment; the vmalert cases run both rules' alert state.
const fs = require("fs")
const path = require("path")

const [url, groupFile, vmalertUrl] = process.argv.slice(2)
const group = JSON.parse(fs.readFileSync(groupFile, "utf8"))
const ruleOf = (alert) => group.rules.find((rule) => rule.alert === alert)
const LOST = ruleOf("PlayStationSignInLost").expr
const FAILING = ruleOf("PlayStationSignInFailing").expr
// The query in PlayStationSignInFailing's summary, which lists the accounts whose
// polls failed: the summary names the account when the list holds one.
const NAMING = /query `([^`]*)`/.exec(
  ruleOf("PlayStationSignInFailing").annotations.summary,
)[1]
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
// Each MQTT message the bridge receives comes back mqttLate after the bridge
// publishes it, and a good poll publishes its availability only once its state
// came back, so its n-th message comes n times mqttLate late. Returns the times
// of the block's lines.
const log = (c, at, block, account, mqttLate = 0) => {
  const times = []
  let messages = 0
  for (const [offset, text] of fixture[block].lines) {
    if (text.includes("MQTT Message received")) messages += 1
    const time =
      at +
      offset +
      (text.includes("MQTT Message received") ? messages * mqttLate : 0)
    times.push(time)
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
  return times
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
const finishes = (outcome) =>
  typeof outcome === "object" && !("unfinished" in outcome)
// A start that finishes, as logged up to its first `accounts` sign-in results:
// those of them PlayStation refused, and no web server yet.
const upTo = (outcome, accounts) =>
  finishes(outcome)
    ? {
        unfinished: ACCOUNTS.slice(0, accounts).filter(
          (account) => outcome[account] === "lost",
        ),
      }
    : outcome
const refusedBy = (outcome) => {
  if (outcome === "stalledAfterRefusal") return [ACCOUNTS[0]]
  if (typeof outcome !== "object") return []
  if ("unfinished" in outcome) return outcome.unfinished
  return ACCOUNTS.filter((account) => outcome[account] === "lost")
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

// A moment to the microsecond, so a reading can fall between two lines a
// millisecond apart.
const isoMicro = (ms) => {
  const whole = Math.floor(ms)
  const micro = Math.round((ms - whole) * 1000)
  return iso(whole).replace("Z", `${String(micro).padStart(3, "0")}Z`)
}
// What vmalert reads at a moment: the rows of the stats query, as "labels=value".
// VictoriaLogs reads the lines from 5 minutes before the moment up to, but not
// at, the moment.
const evaluate = async (tenant, query, at) => {
  const res = await fetch(`${url}/select/logsql/stats_query`, {
    method: "POST",
    headers: headers(tenant),
    body: new URLSearchParams({ query, time: isoMicro(at) }),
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

// The rule, as a sentence: the alert names each account that PlayStation refused
// at the newest start that finished its sign-ins or at any start after it,
// valued at those refusals, while they are within the last 14 days. A refusal
// counts at once, and only a later start that finishes clears it: a start that
// crashes or stalls clears nothing.
// Worked out from the outcomes of the starts a moment follows, not from the logs.
const lostAfter = (outcomes) => {
  const counted = outcomes.slice(Math.max(outcomes.findLastIndex(finishes), 0))
  return ACCOUNTS.map((account) => [
    account,
    counted.filter((outcome) => refusedBy(outcome).includes(account)).length,
  ])
    .filter(([, refusals]) => refusals > 0)
    .map(([account, refusals]) => `account=${account}=${refusals}`)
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
// line is logged; 1.5 and 2.5 seconds after, when only the first and then both
// accounts' results are; 4 seconds (once the start logged all it logs) and 30
// minutes after each; and 13 and 15 days after the last, when the 14 days hold
// every start and then none.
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
          [
            at + 1.5 * SECOND,
            lostAfter([...sequence.slice(0, i), upTo(sequence[i], 1)]),
          ],
          [
            at + 2.5 * SECOND,
            lostAfter([...sequence.slice(0, i), upTo(sequence[i], 2)]),
          ],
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

// PlayStationSignInLost: a start whose refusal is logged on the second and whose
// web server line comes later in that second, which VictoriaLogs' text order of
// _time would put first, so the start's own finish would clear its refusal.
const lostOrderCase = async () => {
  const tenant = (nextTenant += 1)
  const c = container()
  log(c, T0, "starting")
  log(c, T0 + SECOND, "signedIn", ACCOUNTS[0])
  log(c, T0 + 2 * SECOND, "lost", ACCOUNTS[1])
  log(c, T0 + 2 * SECOND + 500, "afterSignIn")
  await ingest(tenant, [c])
  expectRows(
    "PlayStationSignInLost after a start that refused an account on the second and started its web server half a second later",
    await evaluate(tenant, LOST, T0 + 10 * SECOND),
    [`account=${ACCOUNTS[1]}=1`],
  )
}

// PlayStationSignInFailing, as a sentence: the expression returns one row for the
// bridge exactly when an account's newest finished poll in the last 5 minutes
// failed with a refused sign-in, or, after the newest refusal in them, while an
// account can still be the refused one: its first poll to finish after that
// refusal ended within 2.5 seconds of it, and since the refusal it has had no
// good poll and fewer than two polls. The row is valued at the failed polls in
// those 5 minutes of every account whose newest finished poll failed. So
// vmalert's `for:` fires only when the row lasts an hour after the first
// evaluation that saw it. The row ends at the refused account's first good
// poll, unless another account's failed poll ended within 2.5 seconds of the
// last refusal: the log cannot tell then which account was refused, and the row
// lasts until that account's next poll. A poll is finished once its last line, the account's availability,
// is logged, and the bridge's MQTT messages can come back after the next
// account's refusal. While the row is there, the naming query lists the accounts
// whose polls failed when the refusals in the 5 minutes are at least as many as
// the accounts or every account has finished a poll since the newest one, and
// none otherwise, so the summary names an account only when it alone failed and
// one of the refusals must be its own. When the messages of two failing accounts
// overlap, the log does not tell which account a refusal belongs to, and the
// typed cases check the row the rule gives then.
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
// blockOf(account, at) names, or none when it names none, with MQTT messages
// mqttLate late. Returns each poll: its account, the times of its first and
// last line, and its block.
const poll = (c, from, to, interval, blockOf, mqttLate = 0) => {
  const polls = []
  for (let at = from; at < to; at += interval)
    ACCOUNTS.forEach((account, i) => {
      const block = blockOf(account, at)
      if (block === undefined) return
      const times = log(c, at + i * BETWEEN_ACCOUNTS, block, account, mqttLate)
      polls.push({
        account,
        at,
        first: Math.min(...times),
        done: Math.max(...times),
        block,
      })
    })
  return polls
}
const rowsAt = async (tenant, evaluations, query = FAILING) => {
  checks += evaluations.length
  return mapLimit(evaluations, 16, (at) => evaluate(tenant, query, at))
}
// The accounts the naming query lists, from its rows "account_id=<id>=<polls>".
const named = (rows) =>
  rows.map((row) => /^account_id=(\d+)=/.exec(row)?.[1] ?? row).sort()

// One failure of `length` minutes of the account `failing`, with a poll every
// `interval`, while the other account's polls sign in or fail with
// presence errors, read at one of three phases between the evaluations, at
// every evaluation from 6 minutes before the first refused poll to 10 minutes
// after the first good one. It is also read between the lines of its first, a
// middle and its last refused poll, inside its first good poll, and between that
// poll and the other account's next poll, where an evaluation can fall. With
// MQTT messages 100 ms late, the availability of the first account's good poll
// comes back after the second account's refusal, an order the bridge's separate
// publishing allows.
const failingBoundedCase = async ({
  failing,
  other,
  interval,
  length,
  mqttLate,
}) => {
  const tenant = (nextTenant += 1)
  const phase = PHASES[length % PHASES.length]
  const first = T0 + 10 * MINUTE
  const recovered = first + length * MINUTE
  const end = recovered + 11 * MINUTE
  const refusedAt = (at) => at >= first && at < recovered
  const c = start(T0, signedIn)
  const polls = poll(
    c,
    T0 + POLLS_FROM,
    end,
    interval,
    (account, at) => {
      if (account !== failing) return other
      return refusedAt(at) ? "runningSignInRefused" : "accountPolled"
    },
    mqttLate,
  ).map((p) => ({ ...p, failed: p.block !== "accountPolled" }))
  await ingest(tenant, [c])
  const evaluations = []
  for (
    let at = first + phase - 6 * MINUTE;
    at <= recovered + 10 * MINUTE;
    at += MINUTE
  )
    evaluations.push(at)
  const refused = polls.filter((p) => p.account === failing && p.failed)
  const recovery = polls.find((p) => p.account === failing && p.at >= recovered)
  const between = [
    ...new Set(
      [refused[0], refused[Math.floor(refused.length / 2)], refused.at(-1)]
        .flatMap((p) => [p.first + 0.5, p.done - 0.5])
        .concat(
          recovery.first + 0.5,
          recovery.done - 0.5,
          recovery.done + BETWEEN_ACCOUNTS / 2,
        ),
    ),
  ]
  const all = [...evaluations, ...between]
  const got = await rowsAt(tenant, all)
  const name = `PlayStationSignInFailing after a ${length} minute failure of ${failing} with a poll every ${interval / SECOND} seconds while the other account's polls ${other === "accountPolled" ? "sign in" : "fail with presence errors"}${mqttLate > 0 ? `, MQTT messages ${mqttLate} ms late` : ""}`
  const wrong = []
  const withRow = []
  all.forEach((at, i) => {
    const inside = (t) => t > at - 5 * MINUTE && t < at
    // A poll counts once its availability is in the window; one whose first
    // line fell out of the window reads as failed.
    const inWindow = (account) =>
      polls
        .filter((p) => p.account === account && inside(p.done))
        .map((p) => ({ ...p, failed: p.failed || !inside(p.first) }))
    const failingNow = ACCOUNTS.filter(
      (account) => inWindow(account).at(-1)?.failed,
    )
    const failedPolls = (accounts) =>
      accounts.flatMap(inWindow).filter((p) => p.failed).length
    const seen = ACCOUNTS.filter((account) => inWindow(account).length > 0)
    // The refusals in the window, each the first line of its refused poll.
    const refusals = polls
      .filter((p) => p.block === "runningSignInRefused" && inside(p.first))
      .map((p) => p.first)
    const finishedRefusals = polls
      .filter(
        (p) =>
          p.block === "runningSignInRefused" &&
          inside(p.first) &&
          inside(p.done),
      )
      .map((p) => p.first)
    const since = (account, line) =>
      inWindow(account).filter((p) => p.done > line)
    // After the last refusal whose poll finished, an account can still be the
    // refused one while its first poll since ended within 2.5 seconds of it and
    // it has had no good poll and fewer than two polls since.
    const lastFinished = Math.max(...finishedRefusals)
    const waiting =
      finishedRefusals.length > 0 &&
      seen.some((account) => {
        const after = since(account, lastFinished)
        return (
          after.length === 1 &&
          after[0].done - lastFinished <= 2.5 * SECOND &&
          after[0].failed
        )
      })
    const wanted =
      failingNow.length > 0 && (failingNow.includes(failing) || waiting)
        ? [`=${failedPolls(failingNow)}`]
        : []
    const told =
      refusals.length >= seen.length ||
      seen.every((account) => since(account, Math.max(...refusals)).length > 0)
    if (wanted.length > 0)
      withRow.push({
        at,
        accounts: told
          ? ACCOUNTS.filter((account) => failedPolls([account]) > 0)
              .map((account) => ACCOUNT_IDS[account])
              .sort()
          : [],
      })
    if (JSON.stringify(got[i]) !== JSON.stringify(wanted))
      wrong.push(
        `at ${isoMicro(at)} got ${JSON.stringify(got[i])}, want ${JSON.stringify(wanted)}`,
      )
  })
  const names = await rowsAt(
    tenant,
    withRow.map(({ at }) => at),
    NAMING,
  )
  withRow.forEach(({ at, accounts }, i) => {
    if (JSON.stringify(named(names[i])) !== JSON.stringify(accounts))
      wrong.push(
        `at ${isoMicro(at)} the naming query got ${JSON.stringify(names[i])}, want accounts ${JSON.stringify(accounts)}`,
      )
  })
  if (wrong.length > 0)
    failures.push(
      `${name}: ${wrong.length} of ${all.length + withRow.length} readings wrong, ${wrong.slice(0, 2).join("; ")}`,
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
  // The alert fires only when the sign-in stayed lost for an hour: over the
  // evaluations from the first refused poll's end to the refused account's
  // first good poll. Beside an account whose failed poll ends right after the
  // refused one's, the row can last until that account's next poll, 150 ms
  // after the first good one, where no evaluation falls.
  const lost = evaluations.filter(
    (at) => at > refused[0].done && at < recovery.done,
  )
  expectRows(
    `${name}, read at ${phase / SECOND} seconds past the minute`,
    [fires ? "fires" : "quiet"],
    [lost.at(-1) - lost[0] >= HOUR ? "fires" : "quiet"],
  )
}

// Every failure of 1 to 90 minutes, with polls every minute and every 5
// seconds, of the account the length picks while the other account's polls
// sign in or fail with presence errors. The failures around the start, the hour
// and the end of that range fail each account in turn, so the refused account
// polls before and after the other one, and are also read with MQTT messages
// 100 ms late.
const EDGE_LENGTHS = [1, 2, 3, 5, 10, 30, 58, 59, 60, 61, 62, 90]
const failingBoundedCases = async () => {
  let cases = 0
  for (const mqttLate of [0, 100])
    for (const other of ["accountPolled", "pollWithoutPresence"])
      for (const interval of POLL_INTERVALS)
        for (let length = 1; length <= 90; length += 1) {
          const edge = EDGE_LENGTHS.includes(length)
          if (mqttLate > 0 && !edge) continue
          for (const failing of edge
            ? ACCOUNTS
            : [ACCOUNTS[length % ACCOUNTS.length]]) {
            cases += 1
            await failingBoundedCase({
              failing,
              other,
              interval,
              length,
              mqttLate,
            })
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
  // loop after the refusal would log, while the other account's polls sign in,
  // or its first poll after each start fails with a presence error: no row at
  // any evaluation, as the refusal at start belongs to no poll.
  for (const firstPoll of ["accountPolled", "pollWithoutPresence"]) {
    const tenant = (nextTenant += 1)
    const starts = []
    for (let k = 0; k < 18; k += 1) {
      const at = T0 + k * 5 * MINUTE
      const c = start(at, firstLost)
      poll(c, at + POLLS_FROM, at + 5 * MINUTE, MINUTE, (account, t) => {
        if (account !== ACCOUNTS[1]) return undefined
        return t === at + POLLS_FROM ? firstPoll : "accountPolled"
      })
      starts.push(c)
    }
    await ingest(tenant, starts)
    const evaluations = everyMinute(T0 + 30 * SECOND, T0 + 95 * MINUTE)
    const got = await rowsAt(tenant, evaluations)
    expectRows(
      `PlayStationSignInFailing evaluations with a row during 18 refused starts, the other account's first poll after each ${firstPoll === "accountPolled" ? "signed in" : "failing with a presence error"}`,
      evaluations.filter((_, i) => got[i].length > 0).map(iso),
      [],
    )
  }

  // A start refused for one account, then the other account's polls refused
  // from a minute later: a row of that account's refused polls, which the
  // naming query names, as the account refused at start is never polled.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, firstLost)
    poll(c, T0 + POLLS_FROM, T0 + 11 * MINUTE, MINUTE, (account, at) => {
      if (account === ACCOUNTS[0]) return undefined
      return at >= T0 + MINUTE ? "runningSignInRefused" : "accountPolled"
    })
    await ingest(tenant, [c])
    // The good poll 4 seconds after the start, the refused ones 1 to 4 minutes after.
    const at = T0 + 4 * MINUTE + 30 * SECOND
    expectRows(
      "PlayStationSignInFailing 4.5 minutes after a refused start, with 4 refused polls of the other account",
      await evaluate(tenant, FAILING, at),
      ["=4"],
    )
    expectRows(
      "PlayStationSignInFailing's naming query 4.5 minutes after a refused start, with 4 refused polls of the other account",
      named(await evaluate(tenant, NAMING, at)),
      [ACCOUNT_IDS[ACCOUNTS[1]]],
    )
  }

  // Both accounts refused at every poll: one row of both accounts' failed
  // polls, and the naming query lists both, so the summary names neither.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    poll(c, T0 + POLLS_FROM, T0 + 11 * MINUTE, MINUTE, (_, at) =>
      at >= T0 + MINUTE ? "runningSignInRefused" : "accountPolled",
    )
    await ingest(tenant, [c])
    const at = T0 + 10 * MINUTE + 30 * SECOND
    expectRows(
      "PlayStationSignInFailing 10.5 minutes into the refused polls of both accounts",
      await evaluate(tenant, FAILING, at),
      ["=10"],
    )
    expectRows(
      "PlayStationSignInFailing's naming query 10.5 minutes into the refused polls of both accounts",
      named(await evaluate(tenant, NAMING, at)),
      ACCOUNTS.map((account) => ACCOUNT_IDS[account]),
    )
  }

  // MQTT messages 200 ms late, longer than the 150 ms between the accounts,
  // while the first account's polls fail with presence errors: the second
  // account's refusal comes before the first account's availability, so the log
  // does not tell which poll it belongs to, and it counts for the first
  // account's. The second account is refused from minute 10 to 19, then signs in
  // or fails with presence errors. The row starts at the first account's
  // availability, 150 ms before the refused poll's own, and holds after the last
  // refusal while either account can be the refused one, as both polls after it
  // end within 2.5 seconds of it, until each has had a good poll or finished two
  // polls since it: at the second account's good poll at minute 20, or at its
  // failed one.
  // While the refusal can still belong to the second account's unfinished poll,
  // the naming query lists no account, and once both accounts failed, both.
  for (const after of ["accountPolled", "pollWithoutPresence"]) {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    const cycle = (m) => T0 + POLLS_FROM + m * MINUTE
    poll(
      c,
      cycle(0),
      cycle(30),
      MINUTE,
      (account, at) => {
        if (account === ACCOUNTS[0]) return "pollWithoutPresence"
        if (at < cycle(10)) return "accountPolled"
        return at < cycle(20) ? "runningSignInRefused" : after
      },
      200,
    )
    await ingest(tenant, [c])
    const readings = [
      [cycle(10) + 200.5, false],
      [cycle(10) + 201.5, true],
      [cycle(15) + 30 * SECOND, true],
      [cycle(19) + 30 * SECOND, true],
      [cycle(20) + 201.5, true],
      ...(after === "accountPolled"
        ? [
            [cycle(20) + 550.5, true],
            [cycle(20) + 551.5, false],
          ]
        : [
            [cycle(20) + 350.5, true],
            [cycle(20) + 351.5, false],
          ]),
      [cycle(25), false],
    ]
    const got = await rowsAt(
      tenant,
      readings.map(([at]) => at),
    )
    expectRows(
      `PlayStationSignInFailing with MQTT messages 200 ms late, the first account's polls failing with presence errors and the second account's refused, then ${after === "accountPolled" ? "signed in" : "failing with presence errors"}`,
      readings.map(
        ([at], i) => `${isoMicro(at)} ${got[i].length > 0 ? "row" : "none"}`,
      ),
      readings.map(([at, row]) => `${isoMicro(at)} ${row ? "row" : "none"}`),
    )
    const namings = [
      [cycle(10) + 201.5, []],
      [
        cycle(15) + 30 * SECOND,
        ACCOUNTS.map((account) => ACCOUNT_IDS[account]),
      ],
    ]
    const names = await rowsAt(
      tenant,
      namings.map(([at]) => at),
      NAMING,
    )
    expectRows(
      `PlayStationSignInFailing's naming query with MQTT messages 200 ms late, the first account's polls failing with presence errors and the second account's refused, then ${after === "accountPolled" ? "signed in" : "failing with presence errors"}`,
      namings.map(([at], i) => `${isoMicro(at)} ${named(names[i]).join()}`),
      namings.map(([at, want]) => `${isoMicro(at)} ${want.join()}`),
    )
  }

  // The same overlap until the first account signs in at minute 15, while the
  // second account's polls stay refused, with MQTT messages 50 ms late from
  // then on: the first account's good poll ends before the second account's
  // next refusal, and the row holds across that gap, as the refusals so far
  // counted for the first account's polls and the second account has had no
  // good poll since the last one. From then on each refusal counts for the
  // second account's own poll, and once the first account's failed polls have
  // left the 5 minutes, the naming query lists the second account alone.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    const cycle = (m) => T0 + POLLS_FROM + m * MINUTE
    const blockOf = (account, at) => {
      if (account === ACCOUNTS[0])
        return at < cycle(15) ? "pollWithoutPresence" : "accountPolled"
      return at < cycle(10) ? "accountPolled" : "runningSignInRefused"
    }
    poll(c, cycle(0), cycle(15), MINUTE, blockOf, 200)
    poll(c, cycle(15), cycle(30), MINUTE, blockOf, 50)
    await ingest(tenant, [c])
    const readings = [
      [cycle(10) + 200.5, "none"],
      [cycle(10) + 201.5, "=5"],
      [cycle(14) + 30 * SECOND, "=10"],
      [cycle(15) + 101.5, "=5"],
      [cycle(15) + 150.5, "=5"],
      [cycle(15) + 200.5, "=5"],
      [cycle(15) + 201.5, "=6"],
      [cycle(20) + 30 * SECOND, "=5"],
    ]
    const got = await rowsAt(
      tenant,
      readings.map(([at]) => at),
    )
    expectRows(
      "PlayStationSignInFailing with MQTT messages 200 ms late, the first account's polls failing with presence errors and the second account's refused, then the first account signing in before the second's next refusal",
      readings.map(([at], i) => `${isoMicro(at)} ${got[i].join() || "none"}`),
      readings.map(([at, want]) => `${isoMicro(at)} ${want}`),
    )
    expectRows(
      "PlayStationSignInFailing's naming query 5 minutes after the first account signed in beside the refused second account",
      named(await evaluate(tenant, NAMING, cycle(20) + 30 * SECOND)),
      [ACCOUNT_IDS[ACCOUNTS[1]]],
    )
  }

  // MQTT messages 200 ms late while the first account signs in: its state comes
  // back after the second account's refusal and its availability after the
  // second account's, so the first account's state and availability fall on
  // either side of another poll's end. The second account is refused from
  // minute 10 to 19, then signs in. The row and the naming query read each
  // account's polls from its own messages: the refused account alone fails, and
  // its first good poll ends the row. As in the bounded cases, the row counts
  // the polls whose availability is in the 5 minutes and that were refused or
  // whose state fell out of them: 2 at the first refused poll, which adds the
  // good poll 5 minutes before it whose state just fell out, and 4 just before
  // the first good poll, when the oldest refused poll has left the 5 minutes.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    const cycle = (m) => T0 + POLLS_FROM + m * MINUTE
    poll(
      c,
      cycle(0),
      cycle(30),
      MINUTE,
      (account, at) =>
        account === ACCOUNTS[1] && at >= cycle(10) && at < cycle(20)
          ? "runningSignInRefused"
          : "accountPolled",
      200,
    )
    await ingest(tenant, [c])
    const readings = [
      [cycle(10) + 350.5, "none"],
      [cycle(10) + 351.5, "=2"],
      [cycle(15) + 30 * SECOND, "=5"],
      [cycle(19) + 30 * SECOND, "=5"],
      [cycle(20) + 550.5, "=4"],
      [cycle(20) + 551.5, "none"],
      [cycle(25), "none"],
    ]
    const got = await rowsAt(
      tenant,
      readings.map(([at]) => at),
    )
    expectRows(
      "PlayStationSignInFailing with MQTT messages 200 ms late, the first account's polls signing in and the second account's refused, then signed in",
      readings.map(([at], i) => `${isoMicro(at)} ${got[i].join() || "none"}`),
      readings.map(([at, want]) => `${isoMicro(at)} ${want}`),
    )
    expectRows(
      "PlayStationSignInFailing's naming query with MQTT messages 200 ms late, the first account signing in and the second refused",
      named(await evaluate(tenant, NAMING, cycle(15) + 30 * SECOND)),
      [ACCOUNT_IDS[ACCOUNTS[1]]],
    )
  }

  // The first account refused from minute 10 to 19, then failing with presence
  // errors, while the second account, polled 150 ms after it, signs in. The
  // second account's good poll right after each refusal shows the refusal was
  // not its own, so the row ends when the first account's first presence-error
  // poll finishes, before the second account's next poll ends. Only this case
  // reads the rule's "since the refusal it has had no good poll" deciding the
  // row: elsewhere the refused account's own good poll ends it, or the account
  // that can hold the wait has no good poll.
  {
    const tenant = (nextTenant += 1)
    const c = start(T0, signedIn)
    const cycle = (m) => T0 + POLLS_FROM + m * MINUTE
    const polls = poll(c, cycle(0), cycle(30), MINUTE, (account, at) => {
      if (account === ACCOUNTS[1] || at < cycle(10)) return "accountPolled"
      return at < cycle(20) ? "runningSignInRefused" : "pollWithoutPresence"
    })
    await ingest(tenant, [c])
    const doneAt = (account, at) =>
      polls.find((p) => p.account === account && p.at === at).done
    const presenceError = doneAt(ACCOUNTS[0], cycle(20))
    const otherNext = doneAt(ACCOUNTS[1], cycle(20))
    const readings = [
      [cycle(15) + 30 * SECOND, "row"],
      [presenceError - 0.5, "row"],
      [presenceError + 1.5, "none"],
      [otherNext + 1.5, "none"],
    ]
    const got = await rowsAt(
      tenant,
      readings.map(([at]) => at),
    )
    expectRows(
      "PlayStationSignInFailing when the first account's refused polls turn into presence errors beside the second account signed in",
      readings.map(
        ([at], i) => `${isoMicro(at)} ${got[i].length > 0 ? "row" : "none"}`,
      ),
      readings.map(([at, want]) => `${isoMicro(at)} ${want}`),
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
      ["=5"],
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

const ruleState = async (alert) => {
  const res = await fetch(`${vmalertUrl}/api/v1/rules`)
  const groups = (await res.json()).data.groups
  return groups.flatMap((g) => g.rules).find((r) => r.name === alert)
}
// vmalert's alerts of a rule, pending ones included.
const alertsOf = async (alert) => {
  const res = await fetch(`${vmalertUrl}/api/v1/alerts`)
  return (await res.json()).data.alerts.filter((a) => a.name === alert)
}
const waitFor = async (alert, what, ok, timeout) => {
  checks += 1
  const end = Date.now() + timeout
  for (;;) {
    const got = await alertsOf(alert)
    if (ok(got)) return got
    if (Date.now() > end) {
      failures.push(`vmalert: ${what}, got ${JSON.stringify(got)}`)
      return undefined
    }
    await sleep(250)
  }
}
const noLastError = async (alert) => {
  checks += 1
  const { lastError } = await ruleState(alert)
  if (lastError) failures.push(`vmalert: ${alert}'s last error: ${lastError}`)
}

// PlayStationSignInLost in a real vmalert, which test-log-rules.sh gives the rules
// evaluated every second, on log lines dated now: a start that PlayStation
// refuses for one account and that then stalls fires it, restarts that crash,
// stall or stall again after the refusal keep it firing since that refusal, and
// a start that finishes with both accounts signed in resolves it.
const vmalertLostCase = async () => {
  let tries = 0
  while (
    !(await ruleState("PlayStationSignInLost"))?.lastEvaluation?.startsWith("2")
  ) {
    tries += 1
    if (tries > 120) throw new Error("vmalert never evaluated the rules")
    await sleep(250)
  }
  const lostFirst = ([a, ...rest]) =>
    rest.length === 0 &&
    a?.state === "firing" &&
    a.labels.account === ACCOUNTS[0]

  const refused = start(Date.now(), "stalledAfterRefusal")
  await ingest(0, [refused])
  const fired = await waitFor(
    "PlayStationSignInLost",
    `a start that PlayStation refused for ${ACCOUNTS[0]} and that then stalled fires the alert for it alone`,
    lostFirst,
    30 * SECOND,
  )
  if (fired === undefined) return
  const { activeAt } = fired[0]
  // The refused start's last line is dated a second ahead; the restarts must
  // come after it to be the newest container.
  const lastLine = Math.max(...refused.records.map((r) => Date.parse(r._time)))
  await sleep(Math.max(lastLine + SECOND - Date.now(), 0))

  // 15 evaluations, with a start that crashes or stalls every 2 seconds.
  const loopEnd = Date.now() + 15 * SECOND
  const unfinished = ["crash", "stalled", "stalledAfterRefusal"]
  let starts = 0
  let readings = 0
  const wrong = []
  for (let startAt = 0; Date.now() < loopEnd; ) {
    if (Date.now() >= startAt) {
      await ingest(0, [
        start(Date.now(), unfinished[starts % unfinished.length]),
      ])
      starts += 1
      startAt = Date.now() + 2 * SECOND
    }
    const got = await alertsOf("PlayStationSignInLost")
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
    "PlayStationSignInLost",
    "a start that signs in resolves the alert",
    (got) => got.length === 0,
    30 * SECOND,
  )
  await noLastError("PlayStationSignInLost")
}

// PlayStationSignInFailing in the same vmalert, still pending (its `for:` is an
// hour), with polls every 5 seconds: while only the first account's polls are
// refused, the summary names it, also while a refused poll's availability comes
// 3 seconds after its refusal; once the other account's polls also fail, with
// presence errors, the summary names no account and the alert keeps the moment
// it started; the first account's first good poll ends it.
const vmalertFailingCase = async () => {
  const at = Date.now() + SECOND
  const c = start(at, signedIn)
  const pollAt = (k) => at + POLLS_FROM + k * 5 * SECOND
  const refusedUntil = 6
  const presenceErrorsFrom = 3
  const slowPoll = 1
  const slowBy = 3 * SECOND
  for (let k = 0; k < 10; k += 1) {
    const late = k === slowPoll ? slowBy : 0
    log(
      c,
      pollAt(k),
      k < refusedUntil ? "runningSignInRefused" : "accountPolled",
      ACCOUNTS[0],
      late,
    )
    log(
      c,
      pollAt(k) + late + BETWEEN_ACCOUNTS,
      k < presenceErrorsFrom ? "accountPolled" : "pollWithoutPresence",
      ACCOUNTS[1],
    )
  }
  await ingest(0, [c])
  const summaries = {
    named: `PS5 bridge cannot sign in to PlayStation account ${ACCOUNT_IDS[ACCOUNTS[0]]}: renew its token`,
    unnamed:
      "PS5 bridge cannot sign in to a PlayStation account: renew its token",
  }
  // What each reading must show, from 3 seconds after each moment where the
  // answer changes up to the next one: the first refused poll, the other
  // account's first failed poll and the first account's first good one. vmalert
  // evaluates every second at a time rounded down to the second (the group's
  // eval_alignment), so it can show a change up to 2 seconds late.
  const phases = [
    [pollAt(0) + 3 * SECOND, pollAt(presenceErrorsFrom), "named"],
    [pollAt(presenceErrorsFrom) + 3 * SECOND, pollAt(refusedUntil), "unnamed"],
    [pollAt(refusedUntil) + 3 * SECOND, pollAt(9), "none"],
  ]
  const wrong = []
  const seen = { named: 0, unnamed: 0, none: 0 }
  let activeAt
  while (Date.now() < phases[2][1]) {
    const now = Date.now()
    const phase = phases.find(([from, to]) => now >= from && now <= to)
    if (phase !== undefined) {
      const [, , want] = phase
      const got = await alertsOf("PlayStationSignInFailing")
      seen[want] += 1
      const [a, ...rest] = got
      activeAt ??= a?.activeAt
      const ok =
        want === "none"
          ? got.length === 0
          : rest.length === 0 &&
            a?.state === "pending" &&
            a.annotations.summary === summaries[want] &&
            a.activeAt === activeAt
      if (!ok) wrong.push(`${want} at ${iso(now)}: ${JSON.stringify(got)}`)
    }
    await sleep(250)
  }
  checks += 1
  if (wrong.length > 0 || Object.values(seen).some((n) => n < 4))
    failures.push(
      `vmalert: ${wrong.length} PlayStationSignInFailing readings wrong (readings per phase ${JSON.stringify(seen)}): ${wrong.slice(0, 3).join(" ")}`,
    )
  await noLastError("PlayStationSignInFailing")
}

// PlayStationSignInFailing in the same vmalert, with polls every 5 seconds:
// while the first account's polls fail with presence errors and their MQTT
// messages come 200 ms late, the second account's refusals come before the first
// account's availability and count for its polls. When the first account then
// signs in, the second account's next refused poll ends 1.5 seconds after it, so
// an evaluation falls between them. The alert stays pending since the moment it
// started, and its summary names no account, as either can be the refused one.
const vmalertOverlapCase = async () => {
  const at = Date.now() + SECOND
  const c = start(at, signedIn)
  const pollAt = (k) => at + POLLS_FROM + k * 5 * SECOND
  const signsInFrom = 4
  const refusedLater = 1500
  for (let k = 0; k < 8; k += 1) {
    const late = k < signsInFrom ? 200 : 50
    log(
      c,
      pollAt(k),
      k < signsInFrom ? "pollWithoutPresence" : "accountPolled",
      ACCOUNTS[0],
      late,
    )
    log(
      c,
      pollAt(k) + (k === signsInFrom ? refusedLater : BETWEEN_ACCOUNTS),
      "runningSignInRefused",
      ACCOUNTS[1],
      late,
    )
  }
  await ingest(0, [c])
  const summary =
    "PS5 bridge cannot sign in to a PlayStation account: renew its token"
  const wrong = []
  let readings = 0
  let activeAt
  await sleep(Math.max(pollAt(0) + 3 * SECOND - Date.now(), 0))
  while (Date.now() < pollAt(7)) {
    const got = await alertsOf("PlayStationSignInFailing")
    readings += 1
    const [a, ...rest] = got
    activeAt ??= a?.activeAt
    if (
      !(
        rest.length === 0 &&
        a?.state === "pending" &&
        a.annotations.summary === summary &&
        a.activeAt === activeAt
      )
    )
      wrong.push(`at ${iso(Date.now())}: ${JSON.stringify(got)}`)
    await sleep(250)
  }
  checks += 1
  if (wrong.length > 0 || readings < 40)
    failures.push(
      `vmalert: ${wrong.length} of ${readings} PlayStationSignInFailing readings did not show the alert pending since ${activeAt} with no account named while the first account signed in before the refused second account's next poll: ${wrong.slice(0, 3).join(" ")}`,
    )
  await noLastError("PlayStationSignInFailing")
}

const main = async () => {
  const lostSequences = await lostCases()
  await lostOrderCase()
  const failingLengths = await failingBoundedCases()
  await failingCases()
  await vmalertLostCase()
  await vmalertFailingCase()
  await vmalertOverlapCase()
  if (failures.length > 0) {
    console.error(`FAIL: ${failures.length} of ${checks} checks`)
    // The first and the last failures: the vmalert cases run last.
    const shown =
      failures.length > 20
        ? [...failures.slice(0, 10), "...", ...failures.slice(-10)]
        : failures
    for (const failure of shown) console.error(`  ${failure}`)
    process.exit(1)
  }
  console.log(
    `PlayStationSignInLost: ${lostSequences} sequences of 1 to 3 starts read at every moment as the rule says, a refusal on the second counts before its start's later web server line, and in vmalert a start that refuses an account and stalls fires it, restarts that crash or stall keep it and a start that finishes signed in resolves it; PlayStationSignInFailing: ${failingLengths} failures of 1 to 90 minutes have a row until the refused account's first good poll beside an account that signs in or whose failed polls come before it, and up to a poll later beside one whose failed polls end right after it, also when read between a poll's lines and with MQTT messages 100 ms late, fire only when the sign-in stayed lost for an hour, and are named only beside an account that signs in once a refusal must be the account's own; with MQTT messages 200 ms late a refusal before the other failing account's availability keeps one row with no account named until each account that can be the refused one has had a good poll or two polls since it, also when the other account signs in first, and beside an account that signs in only the refused account counts and is named; refused starts and presence errors give none, and a refusal that turns into presence errors beside an account that signs in ends when the first presence-error poll finishes; and in vmalert a late availability keeps the alert, the summary drops the account without the alert starting over, and the alert keeps its start when the other failing account signs in before the refused one's next poll (${checks} checks)`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
