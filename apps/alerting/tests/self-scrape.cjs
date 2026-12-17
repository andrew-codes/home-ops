// Reads the readings two vmagents stored while both ran (VictoriaMetrics' export
// format, one series per line) for scripts/test-self-scrape.sh.
//   wait <count>  succeeds once <count> vmagents have 3 readings each
//   check         Intent: "a planned vmagent rollout no longer inflates vmagent's
//                 own counters, so its dashboard shows no false spike". A counter
//                 that goes down within one series reads as a reset, and the next
//                 reading counts in full.
const readings = require("fs")
  .readFileSync(0, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line))

const named = (name) =>
  readings.filter(({ metric }) => metric.__name__ === name)

const [mode, count] = process.argv.slice(2)

if (mode === "wait") {
  const seen = new Map()
  for (const start of named("process_start_time_seconds").flatMap(
    ({ values }) => values,
  ))
    seen.set(start, (seen.get(start) ?? 0) + 1)
  const ready = [...seen.values()].filter((times) => times >= 3)
  process.exit(ready.length >= Number(count) ? 0 : 1)
}

const failures = []

const counters = readings.filter(({ metric }) =>
  /_(total|sum|count|bucket)$/.test(metric.__name__),
)
const falling = counters.filter(({ values }) =>
  values.some((value, i) => i > 0 && value < values[i - 1]),
)
if (counters.length === 0) failures.push("vmagent stored no counters")
for (const { metric, values } of falling)
  failures.push(`${metric.__name__} goes down: ${values.join(" ")}`)

// ProcessRestartingTooOften reads the first across pods, the dashboard's Uptime
// table matches the other two with each other, and TargetDown opens an incident
// per set of labels on `up`.
for (const name of [
  "process_start_time_seconds",
  "vm_app_start_timestamp",
  "up",
]) {
  const labels = named(name).map(({ metric }) => metric)
  if (labels.length !== 1)
    failures.push(
      `${name} has ${labels.length} series instead of 1: ${JSON.stringify(labels)}`,
    )
}

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} problem(s)`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log(
  `two vmagents at once: none of ${counters.length} counter series goes down, and the start times stay in one series`,
)
