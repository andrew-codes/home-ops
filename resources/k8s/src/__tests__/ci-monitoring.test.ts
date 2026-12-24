import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseAllDocuments } from "yaml"

/* eslint-disable @typescript-eslint/no-explicit-any */
type Document = Record<string, any>
const root = path.join(__dirname, "../../../..")

const render = (directory: string): Document[] => {
  const result = spawnSync("kubectl", ["kustomize", directory], {
    encoding: "utf8",
  })
  if (result.status !== 0) throw new Error(result.stderr)
  return parseAllDocuments(result.stdout).map((document) => document.toJS())
}

const jobsAndAlerts = (documents: Document[]) => {
  const agent = documents.find(
    (doc) => doc.kind === "HelmRelease" && doc.metadata.name === "vmagent",
  )
  return {
    jobs: agent.spec.values.config.scrape_configs.filter((job: Document) =>
      ["ci-node", "ci-listener"].includes(job.job_name),
    ),
    alerts: documents
      .filter(
        (doc) => doc.kind === "VMRule" && doc.metadata.name === "ci-runners",
      )
      .flatMap((doc) =>
        doc.spec.groups.flatMap((group: Document) =>
          group.rules.map((rule: Document) => rule.alert),
        ),
      ),
  }
}

test("HOO-706 monitoring is absent until the single CI component is enabled", () => {
  const original = path.join(root, "deployments/production/metrics")
  expect(jobsAndAlerts(render(original))).toEqual({ jobs: [], alerts: [] })
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ci-monitoring-"))
  try {
    const base = path.join(scratch, "deployments/base/metrics")
    const production = path.join(scratch, "deployments/production/metrics")
    fs.mkdirSync(path.dirname(base), { recursive: true })
    fs.mkdirSync(path.dirname(production), { recursive: true })
    fs.cpSync(path.join(root, "deployments/base/metrics"), base, {
      recursive: true,
    })
    fs.cpSync(original, production, { recursive: true })
    fs.appendFileSync(
      path.join(production, "kustomization.yaml"),
      "\ncomponents:\n  - ci-monitoring\n",
    )
    const enabled = jobsAndAlerts(render(production))
    expect(enabled.jobs.map((job: Document) => job.job_name)).toEqual([
      "ci-node",
      "ci-listener",
    ])
    expect(
      enabled.jobs.map((job: Document) => job.static_configs[0].targets),
    ).toEqual([["192.168.50.10"], ["192.168.50.10"]])
    expect(
      enabled.jobs.map((job: Document) => job.relabel_configs[0].replacement),
    ).toEqual(["${1}:9100", "${1}:30080"])
    expect(enabled.alerts).toEqual(["CIVMDown", "CIRunnerListenerDown"])
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

test("HOO-706 listener metrics service selects the configured listener over TCP", () => {
  const docs = render(path.join(root, "infrastructure/ci/arc"))
  const service = docs.find(
    (doc) =>
      doc.kind === "Service" &&
      doc.metadata.name === "control4-drivers-listener-metrics",
  )
  const runnerSet = docs.find(
    (doc) =>
      doc.kind === "HelmRelease" &&
      doc.metadata.name === "control4-drivers-linux",
  )
  const controller = docs.find(
    (doc) => doc.kind === "HelmRelease" && doc.metadata.name === "arc",
  )
  expect(service.metadata.namespace).toBe("arc-systems")
  expect(runnerSet.spec.values.listenerTemplate.metadata.labels).toEqual(
    expect.objectContaining(service.spec.selector),
  )
  expect(service.spec.ports).toEqual([
    {
      name: "metrics",
      port: 8080,
      targetPort: 8080,
      nodePort: 30080,
      protocol: "TCP",
    },
  ])
  expect(controller.spec.values.metrics).toEqual({
    controllerManagerAddr: "0",
    listenerAddr: ":8080",
    listenerEndpoint: "/metrics",
  })
})

test("HOO-706 caps five unprivileged runner pods without a node pin", () => {
  const docs = render(path.join(root, "infrastructure/ci/arc"))
  const runnerSet = docs.find(
    (doc) =>
      doc.kind === "HelmRelease" &&
      doc.metadata.name === "control4-drivers-linux",
  )
  const quota = docs.find(
    (doc) => doc.kind === "ResourceQuota" && doc.metadata.name === "runners",
  )
  const values = runnerSet.spec.values
  const pod = values.template.spec
  const runner = pod.containers.find(
    (container: Document) => container.name === "runner",
  )
  expect([values.minRunners, values.maxRunners]).toEqual([0, 5])
  expect(runner.resources.limits).toEqual({
    cpu: "2",
    memory: "4Gi",
    "ephemeral-storage": "5Gi",
  })
  expect(quota.spec.hard).toEqual({
    pods: "5",
    "requests.cpu": "2500m",
    "requests.memory": "5Gi",
    "requests.ephemeral-storage": "5Gi",
    "limits.cpu": "10",
    "limits.memory": "20Gi",
    "limits.ephemeral-storage": "25Gi",
  })
  expect(pod.nodeSelector).toBeUndefined()
  expect(pod.priorityClassName).toBeUndefined()
  for (const container of [...pod.initContainers, ...pod.containers]) {
    expect(container.securityContext?.privileged).not.toBe(true)
  }
})
