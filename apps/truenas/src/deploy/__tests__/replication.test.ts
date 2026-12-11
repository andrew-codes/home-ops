import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const deploy = path.join(__dirname, "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Task = Record<string, unknown>
type Result = { status: number | null; output: string; calls: string[] }

const DRIVER = "auto-%Y-%m-%d_%H-%M"
const PARENT: Record<string, string> = {
  "fast/k8s": "k8s-%Y-%m-%d_%H-%M",
  "fast/nfs": "nfs-%Y-%m-%d_%H-%M",
}

const task = (source: string, target: string, over: Task = {}): Task => ({
  id: 7,
  name: "someone's own name",
  direction: "PUSH",
  source_datasets: [source],
  target_dataset: target,
  also_include_naming_schema: [PARENT[source], DRIVER],
  ...over,
})

const ALL = [
  "tank/replicas",
  "fast/k8s",
  "fast/nfs",
  "tank/replicas/fast-k8s",
  "tank/replicas/fast-nfs",
]

// Runs tasks/replication.yml against a stand-in midclt that prints the given
// live tasks and datasets and logs every call. Needs ansible-playbook.
type Dataset = {
  id: string
  encrypted?: boolean
  encryption_root?: string | null
}

const runPlay = (
  live: Task[],
  datasets: (string | Dataset)[] = ALL,
  snapshotTasks: Task[] = [],
): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-replication-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const liveFile = path.join(dir, "live.json")
  fs.writeFileSync(liveFile, JSON.stringify(live))
  const snapFile = path.join(dir, "snap.json")
  fs.writeFileSync(snapFile, JSON.stringify(snapshotTasks))
  const datasetFile = path.join(dir, "datasets.json")
  fs.writeFileSync(
    datasetFile,
    JSON.stringify(
      datasets.map((d) =>
        typeof d === "string"
          ? { id: d, encrypted: false, encryption_root: null }
          : { encrypted: false, encryption_root: null, ...d },
      ),
    ),
  )
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
echo "$*" >> '${log}'
case "$1" in
  replication.query) cat '${liveFile}' ;;
  pool.dataset.query) cat '${datasetFile}' ;;
  pool.snapshottask.query) cat '${snapFile}' ;;
  replication.create|pool.snapshottask.create) echo '{}' ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const playbook = path.join(dir, "play.yml")
  fs.writeFileSync(
    playbook,
    `---
- hosts: localhost
  gather_facts: no
  connection: local
  vars_files:
    - ${path.join(deploy, "vars", "replication.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", "replication.yml")}
`,
  )
  const result = spawnSync("ansible-playbook", [playbook], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ANSIBLE_NOCOLOR: "1",
      ANSIBLE_HOME: path.join(dir, "ansible-home"),
      ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
    },
  })
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : []
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
  }
}

const creates = (calls: string[]): Record<string, any>[] =>
  calls
    .filter((call) => call.startsWith("replication.create"))
    .map((call) => JSON.parse(call.slice(call.indexOf("{"))))

const snapCreates = (calls: string[]): Record<string, any>[] =>
  calls
    .filter((call) => call.startsWith("pool.snapshottask.create"))
    .map((call) => JSON.parse(call.slice(call.indexOf("{"))))

describe("replication tasks", () => {
  it("creates both recursive replications on a host that has none", () => {
    const result = runPlay([])

    expect(result.status).toBe(0)
    const made = creates(result.calls)
    expect(made.map((c) => [c.source_datasets, c.target_dataset])).toEqual([
      [["fast/k8s"], "tank/replicas/fast-k8s"],
      [["fast/nfs"], "tank/replicas/fast-nfs"],
    ])
    expect(made[0]).toMatchObject({
      direction: "PUSH",
      transport: "LOCAL",
      recursive: true,
      also_include_naming_schema: [PARENT["fast/k8s"], DRIVER],
      encryption: true,
      encryption_inherit: true,
      auto: true,
      retention_policy: "SOURCE",
      schedule: { minute: "0", hour: "3" },
    })
    expect(made[1].also_include_naming_schema).toEqual([PARENT["fast/nfs"], DRIVER])
    expect(result.output).toContain("fast/nfs to tank/replicas/fast-nfs: created")
  })

  it("creates a recursive hourly snapshot task per parent, with a schema distinct from the driver's", () => {
    const result = runPlay([])

    expect(result.status).toBe(0)
    const made = snapCreates(result.calls)
    expect(made).toEqual([
      expect.objectContaining({
        dataset: "fast/k8s",
        naming_schema: PARENT["fast/k8s"],
        recursive: true,
        lifetime_value: 2,
        lifetime_unit: "WEEK",
        schedule: expect.objectContaining({ minute: "0", hour: "*" }),
      }),
      expect.objectContaining({
        dataset: "fast/nfs",
        naming_schema: PARENT["fast/nfs"],
        recursive: true,
      }),
    ])
    made.forEach((m) => expect(m.naming_schema).not.toBe(DRIVER))
    // the snapshot tasks come before the replications that carry them
    const first = (prefix: string) =>
      result.calls.findIndex((c) => c.startsWith(prefix))
    expect(first("pool.snapshottask.create")).toBeLessThan(
      first("replication.create"),
    )
  })

  it("adopts existing parent snapshot tasks and leaves the driver's per-volume tasks alone", () => {
    const result = runPlay(
      [],
      ALL,
      [
        { id: 1, dataset: "fast/k8s", naming_schema: PARENT["fast/k8s"] },
        { id: 2, dataset: "fast/nfs", naming_schema: PARENT["fast/nfs"] },
        { id: 3, dataset: "fast/k8s/pvc-abc", naming_schema: DRIVER },
        // same dataset, driver schema: does not count as the parent task
        { id: 4, dataset: "fast/nfs", naming_schema: DRIVER },
      ],
    )

    expect(result.status).toBe(0)
    expect(snapCreates(result.calls)).toEqual([])
    expect(result.output).toContain("exists, unchanged")
  })

  it("creates only the missing parent snapshot task", () => {
    const result = runPlay([], ALL, [
      { id: 1, dataset: "fast/k8s", naming_schema: PARENT["fast/k8s"] },
    ])

    expect(snapCreates(result.calls).map((c) => c.dataset)).toEqual(["fast/nfs"])
  })

  it("does not create a snapshot task for a missing parent dataset", () => {
    const result = runPlay(
      [],
      ["fast/k8s", "tank/replicas/fast-k8s", "tank/replicas/fast-nfs"],
    )

    expect(snapCreates(result.calls).map((c) => c.dataset)).toEqual(["fast/k8s"])
    expect(result.output).toContain("fast/nfs does not exist")
  })

  it("does not adopt a task that carries only one of the two schemas", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/fast-k8s", {
        also_include_naming_schema: [DRIVER],
      }),
    ])

    expect(result.status).not.toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/fast-nfs",
    ])
  })

  it("adopts an equivalent task by source, target and schema, whatever its name", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/fast-k8s", { id: 3 }),
      task("fast/nfs", "tank/replicas/fast-nfs", { id: 4, name: "other" }),
    ],
      ALL,
      [
        { id: 1, dataset: "fast/k8s", naming_schema: PARENT["fast/k8s"] },
        { id: 2, dataset: "fast/nfs", naming_schema: PARENT["fast/nfs"] },
      ],
    )

    expect(result.status).toBe(0)
    expect(creates(result.calls)).toEqual([])
    expect(result.output).toContain("exists (task someone's own name)")
    expect(result.output).toMatch(/changed=0\b/)
  })

  it("creates only the one that is missing", () => {
    const result = runPlay([task("fast/k8s", "tank/replicas/fast-k8s")])

    expect(result.status).toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/fast-nfs",
    ])
  })

  it("fails without a second task when the same pair has another schema", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/fast-k8s", {
        also_include_naming_schema: ["daily-%Y-%m-%d"],
      }),
    ])

    expect(result.status).not.toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/fast-nfs",
    ])
    expect(result.output).toContain("not created")
  })

  it("does not create a task whose source dataset is missing", () => {
    const result = runPlay(
      [],
      ["fast/k8s", "tank/replicas/fast-k8s", "tank/replicas/fast-nfs"],
    )

    expect(result.status).toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/fast-k8s",
    ])
    expect(result.output).toContain("source fast/nfs does not exist")
  })

  it("reports and leaves a replica that does not inherit the encryption of its parent", () => {
    const result = runPlay(
      [],
      [
        {
          id: "tank/replicas",
          encrypted: true,
          encryption_root: "tank/replicas",
        },
        "fast/k8s",
        "fast/nfs",
        // its own encryption root, not the parent's
        {
          id: "tank/replicas/fast-k8s",
          encrypted: true,
          encryption_root: "tank/replicas/fast-k8s",
        },
        {
          id: "tank/replicas/fast-nfs",
          encrypted: true,
          encryption_root: "tank/replicas",
        },
      ],
    )

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "ENCRYPTION DRIFT: tank/replicas/fast-k8s does not inherit the encryption of tank/replicas",
    )
    expect(result.output).not.toContain("ENCRYPTION DRIFT: tank/replicas/fast-nfs")
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/fast-nfs",
    ])
  })

  it("accepts replicas that inherit an encrypted parent", () => {
    const encrypted = { encrypted: true, encryption_root: "tank/replicas" }
    const result = runPlay(
      [],
      [
        { id: "tank/replicas", ...encrypted },
        "fast/k8s",
        "fast/nfs",
        { id: "tank/replicas/fast-k8s", ...encrypted },
        { id: "tank/replicas/fast-nfs", ...encrypted },
      ],
    )

    expect(result.status).toBe(0)
    expect(creates(result.calls)).toHaveLength(2)
  })
})
