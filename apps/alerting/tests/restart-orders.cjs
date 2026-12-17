// Prints a vmalert-tool test file that runs ProcessRestartingTooOften over every
// case in two ranges too long to type out. Intent: "One planned vmagent rollout
// does not fire the alert, three real restarts in 30 minutes do", whether a
// restart keeps the pod or replaces it.
// - One, two and three restarts. Each one keeps the pod, or replaces it with the
//   readings of the old and new pods arriving in every order while both run.
// - Three restarts after the process was gone for every whole minute up to 60,
//   with the first of them in the old pod or in a new one.
// Every pod writes its own series, as scripts/test-self-scrape.sh checks.
// JSON is YAML, so scripts/test-rules.sh saves the output as a test file.

// vmalert-tool starts its clock here (2000-01-01T00:00:00Z).
const CLOCK = 946684800
const SCRAPE = 10
const MINUTE = 60 / SCRAPE
// Started the day before the test.
const RUNNING = CLOCK - 86400
// The first reading of a new series counts as a start, so the first process runs
// for longer than the 30 minutes the rule looks back.
const LEAD = 40
const NONE = "_"
const KEPT = "kept"

const times = (count, value) => Array(count).fill(value)

const ordersOf = (length) =>
  Array.from({ length: 2 ** length }, (_, bits) =>
    Array.from({ length }, (_, i) => (bits >> i) & 1),
  )

const combine = (count, orders) =>
  count === 0
    ? [[]]
    : combine(count - 1, orders).flatMap((done) =>
        orders.map((order) => [...done, order]),
      )

// The test format writes n equal readings as `<value>x<n - 1>`, and n missing
// ones as `_x<n>`.
const runLength = (readings) => {
  const runs = []
  for (const value of readings) {
    const last = runs.at(-1)
    if (last?.value === value) last.count += 1
    else runs.push({ value, count: 1 })
  }
  return runs
    .map(({ value, count }) => `${value}x${value === NONE ? count : count - 1}`)
    .join(" ")
}

const seriesOf = (instance, pods) =>
  pods.map((readings, i) => ({
    series: `process_start_time_seconds{job="vmagent",instance="${instance}",pod="vmagent-${i}"}`,
    values: runLength(readings),
  }))

const firing = (instance) => ({
  exp_labels: { severity: "warning", job: "vmagent", instance },
  exp_annotations: {
    summary: "vmagent keeps restarting",
    description: `vmagent (${instance}) restarted 3 times in the last 30 minutes. It is crash-looping or being killed.`,
    dashboard_url:
      "https://grafana.smith-simms.family/dashboards?query=VictoriaMetrics",
  },
})

// A restart every 5 minutes from minute 40. Where an order holds 0 the old pod's
// reading arrives, where it holds 1 the new pod's.
const restarts = (count, overlap) => {
  const cases = combine(count, [KEPT, ...ordersOf(overlap)])
  const nameOf = (orders) =>
    orders.map((order) => (order === KEPT ? KEPT : order.join(""))).join("-")
  const inputs = cases.flatMap((orders) => {
    let start = RUNNING
    const pods = [times(LEAD * MINUTE, start)]
    orders.forEach((order, i) => {
      const minute = LEAD + i * 5
      const next = CLOCK + minute * 60 - 2
      const old = pods.at(-1)
      if (order === KEPT) {
        old.push(...times(5 * MINUTE, next))
      } else {
        old.push(...order.map((isNew) => (isNew ? NONE : start)))
        pods.push([
          ...times(minute * MINUTE, NONE),
          ...order.map((isNew) => (isNew ? next : NONE)),
          ...times(5 * MINUTE - overlap, next),
        ])
      }
      start = next
    })
    return seriesOf(nameOf(orders), pods)
  })
  return {
    name: `${count} restart(s), each in the same pod or with every order of ${overlap} readings from two pods`,
    interval: `${SCRAPE}s`,
    input_series: inputs,
    alert_rule_test: [
      {
        eval_time: `${LEAD + 5 * count - 1}m`,
        alertname: "ProcessRestartingTooOften",
        exp_alerts:
          count < 3 ? [] : cases.map((orders) => firing(nameOf(orders))),
      },
    ],
  }
}

// Starts every 8 minutes, the first one after the gap.
const outages = () => {
  const gaps = Array.from({ length: 61 }, (_, minutes) => minutes)
  const first = LEAD + 60
  const starts = [first, first + 8, first + 16]
  const cases = gaps.flatMap((gap) =>
    ["same", "new"].map((pod) => ({ gap, pod, name: `gone-${gap}m-${pod}` })),
  )
  return {
    name: "3 restarts, after every outage of 0 to 60 whole minutes",
    interval: `${SCRAPE}s`,
    input_series: cases.flatMap(({ gap, pod, name }) => {
      const before = times((first - gap) * MINUTE, RUNNING)
      const gone = times(gap * MINUTE, NONE)
      const after = starts.flatMap((minute) =>
        times(8 * MINUTE, CLOCK + minute * 60 - 2),
      )
      return seriesOf(
        name,
        pod === "same"
          ? [[...before, ...gone, ...after]]
          : [before, [...times(first * MINUTE, NONE), ...after]],
      )
    }),
    alert_rule_test: [
      {
        eval_time: `${starts[2] - 1}m`,
        alertname: "ProcessRestartingTooOften",
        exp_alerts: [],
      },
      {
        eval_time: `${starts[2] + 1}m`,
        alertname: "ProcessRestartingTooOften",
        exp_alerts: cases.map(({ name }) => firing(name)),
      },
    ],
  }
}

console.log(
  JSON.stringify({
    rule_files: ["base-rules.yaml"],
    evaluation_interval: "1m",
    tests: [restarts(1, 6), restarts(2, 3), restarts(3, 3), outages()],
  }),
)
