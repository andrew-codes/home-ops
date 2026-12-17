// Prints a vmalert-tool test file that runs VMAgentDroppingData and
// VMAgentQueueDroppingData over a rollout of vmagent. Intent: "a planned vmagent
// rollout cannot fire VMAgentDroppingData for data dropped long before", and data
// dropped around the rollout still fires it, once, whichever pod dropped it.
// Every pod writes its own series, as scripts/test-self-scrape.sh checks.
// JSON is YAML, so scripts/test-rules.sh saves the output as a test file.

const SCRAPE = 10
const MINUTE = 60 / SCRAPE
// The rollout starts here, long after the old pod dropped the data in its total.
const ROLLOUT = 10
// How long the new pod's readings go on after both pods ran.
const AFTER = 12
const NONE = "_"

const dashboard_url =
  "https://grafana.smith-simms.family/dashboards?query=vmagent"

const alerts = [
  {
    alertname: "VMAgentDroppingData",
    metric: "vmagent_remotewrite_packets_dropped_total",
    label: 'url="1:secret-url"',
    totals: [0, 1, 5000],
    byOld: 3,
    byNew: 4,
    // What the new pod dropped before its first reading counts too.
    firstReadings: ["first", "later"],
    annotations: (instance, dropped) => ({
      summary: "vmagent is losing metrics",
      description: `vmagent (${instance}) dropped ${dropped} blocks of samples in the last 5 minutes before they reached VictoriaMetrics. Those metrics are lost; VictoriaMetrics is rejecting or not accepting writes.`,
      dashboard_url,
    }),
  },
  {
    alertname: "VMAgentQueueDroppingData",
    metric: "vm_persistentqueue_bytes_dropped_total",
    label: 'path="/tmpData/persistent-queue/1_6EF5AA819049808F"',
    totals: [0, 4096, 8 * 1024 ** 3],
    byOld: 3 * 1024 ** 2,
    byNew: 4 * 1024 ** 2,
    // increase() takes a large first reading for an old total. A queue cannot
    // fill up and drop data before a new pod's first reading.
    firstReadings: ["later"],
    annotations: (instance, dropped) => ({
      summary: "vmagent is losing queued metrics",
      description: `vmagent (${instance}) dropped ${dropped / 1024 ** 2}MiB of queued samples in the last 5 minutes because its disk queue is full. Those metrics are lost; VictoriaMetrics has been unreachable or too slow for a long time.`,
      dashboard_url,
    }),
  },
]

// At each scrape while both pods run, a reading arrives from the old pod, the new
// pod or both.
const ordersOf = (length) =>
  length === 0
    ? [""]
    : ordersOf(length - 1).flatMap((done) =>
        ["o", "n", "b"].map((from) => done + from),
      )

// `old` and `fresh` give a pod's counter for its nth reading during and after the
// overlap. The old pod's readings before the overlap all hold `total`.
const rollout = ({ metric, label }, instance, total, order, old, fresh) => {
  const readings = (from, valueOf) => {
    let count = 0
    return [...order].map((by) =>
      by === from || by === "b" ? valueOf(count++) : NONE,
    )
  }
  const overlap = readings("n", fresh)
  const seen = overlap.filter((value) => value !== NONE).length
  const pods = {
    "vmagent-old": [
      ...Array(ROLLOUT * MINUTE).fill(total),
      ...readings("o", old),
    ],
    "vmagent-new": [
      ...Array(ROLLOUT * MINUTE).fill(NONE),
      ...overlap,
      ...Array.from({ length: AFTER * MINUTE }, (_, i) => fresh(seen + i)),
    ],
  }
  return Object.entries(pods).map(([pod, values]) => ({
    series: `${metric}{job="vmagent",instance="${instance}",pod="${pod}",${label}}`,
    values: values.join(" "),
  }))
}

const oldTotals = (alert) => {
  const cases = alert.totals.flatMap((total) =>
    ordersOf(4).map((order) => ({ total, order })),
  )
  return {
    name: `${alert.alertname} stays quiet for an old total, in every order of 4 scrapes of two pods`,
    interval: `${SCRAPE}s`,
    input_series: cases.flatMap(({ total, order }) =>
      rollout(
        alert,
        `${total}-${order}`,
        total,
        order,
        () => total,
        () => 0,
      ),
    ),
    alert_rule_test: Array.from({ length: AFTER - 1 }, (_, i) => ({
      eval_time: `${ROLLOUT + i}m`,
      alertname: alert.alertname,
      exp_alerts: [],
    })),
  }
}

// The old pod drops data just before its first reading in the overlap, the new pod
// before its first reading or before its third.
const newDrops = (alert) => {
  const cases = alert.totals.flatMap((total) =>
    ordersOf(3).flatMap((order) =>
      [false, true].flatMap((oldDrops) =>
        [null, ...alert.firstReadings]
          // Without a reading in the overlap, nothing shows what the old pod dropped.
          .filter((when) => (oldDrops ? /[ob]/.test(order) : when))
          .map((when) => ({
            total,
            order,
            when,
            instance: `${total}-${order}-${oldDrops ? "old" : "quiet"}-${when ?? "quiet"}`,
            byOld: oldDrops ? alert.byOld : 0,
            byNew: when ? alert.byNew : 0,
          })),
      ),
    ),
  )
  return {
    name: `${alert.alertname} fires once for data dropped around a rollout`,
    interval: `${SCRAPE}s`,
    input_series: cases.flatMap(
      ({ total, order, when, instance, byOld, byNew }) =>
        rollout(
          alert,
          instance,
          total,
          order,
          () => total + byOld,
          (nth) => (when === "first" || nth >= 2 ? byNew : 0),
        ),
    ),
    alert_rule_test: [
      {
        eval_time: `${ROLLOUT + 2}m`,
        alertname: alert.alertname,
        exp_alerts: cases.map(({ instance, byOld, byNew }) => ({
          exp_labels: { severity: "critical", job: "vmagent", instance },
          exp_annotations: alert.annotations(instance, byOld + byNew),
        })),
      },
      {
        eval_time: `${ROLLOUT + 8}m`,
        alertname: alert.alertname,
        exp_alerts: [],
      },
    ],
  }
}

console.log(
  JSON.stringify({
    rule_files: ["base-rules.yaml"],
    evaluation_interval: "1m",
    tests: alerts.flatMap((alert) => [oldTotals(alert), newDrops(alert)]),
  }),
)
