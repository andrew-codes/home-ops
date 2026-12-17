// Prints a vmalert-tool test file that runs ProcessRestartingTooOften over every
// case in two ranges too long to type out. Intent: "One planned vmagent rollout
// does not fire the alert, three real restarts in 30 minutes do".
// - One, two and three rollouts, with the readings of the old and new pods
//   arriving in every order while both run.
// - Three restarts after the process was gone for every whole minute up to 60.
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

const series = (instance, readings) => ({
  series: `process_start_time_seconds{job="vmagent",instance="${instance}"}`,
  values: readings.join(" "),
})

const firing = (instance) => ({
  exp_labels: { severity: "warning", job: "vmagent", instance },
  exp_annotations: {
    summary: "vmagent keeps restarting",
    description: `vmagent (${instance}) restarted 3 times in the last 30 minutes. It is crash-looping or being killed.`,
    dashboard_url:
      "https://grafana.smith-simms.family/dashboards?query=VictoriaMetrics",
  },
})

// A rollout every 5 minutes from minute 40. Where an order holds 0 the old pod's
// reading arrives, where it holds 1 the new pod's.
const rollouts = (count, overlap) => {
  const cases = combine(count, ordersOf(overlap))
  const nameOf = (orders) => orders.map((order) => order.join("")).join("-")
  const inputs = cases.map((orders) => {
    let start = RUNNING
    const readings = Array(LEAD * MINUTE).fill(start)
    orders.forEach((order, i) => {
      const next = CLOCK + (LEAD + i * 5) * 60 - 2
      readings.push(...order.map((isNew) => (isNew ? next : start)))
      readings.push(...Array(5 * MINUTE - overlap).fill(next))
      start = next
    })
    return series(nameOf(orders), readings)
  })
  return {
    name: `${count} rollout(s), every order of ${overlap} overlapping readings each`,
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
  return {
    name: "3 restarts, after every outage of 0 to 60 whole minutes",
    interval: `${SCRAPE}s`,
    input_series: gaps.map((gap) =>
      series(`gone-${gap}m`, [
        ...Array((first - gap) * MINUTE).fill(RUNNING),
        ...Array(gap * MINUTE).fill("_"),
        ...starts.flatMap((minute) =>
          Array(8 * MINUTE).fill(CLOCK + minute * 60 - 2),
        ),
      ]),
    ),
    alert_rule_test: [
      {
        eval_time: `${starts[2] - 1}m`,
        alertname: "ProcessRestartingTooOften",
        exp_alerts: [],
      },
      {
        eval_time: `${starts[2] + 1}m`,
        alertname: "ProcessRestartingTooOften",
        exp_alerts: gaps.map((gap) => firing(`gone-${gap}m`)),
      },
    ],
  }
}

console.log(
  JSON.stringify({
    rule_files: ["base-rules.yaml"],
    evaluation_interval: "1m",
    tests: [rollouts(1, 6), rollouts(2, 3), rollouts(3, 3), outages()],
  }),
)
