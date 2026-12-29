import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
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

const SCHEMA = "auto-%Y-%m-%d_%H-%M"

// A task as the play wants it: fast/k8s is encrypted so it sends no dataset
// properties, fast/nfs is not and sends them.
const task = (source: string, target: string, over: Task = {}): Task => ({
  id: 7,
  name: "someone's own name",
  direction: "PUSH",
  source_datasets: [source],
  target_dataset: target,
  also_include_naming_schema: [SCHEMA],
  properties: source !== "fast/k8s",
  encryption: true,
  encryption_inherit: true,
  ...over,
})

const snapshotTask = (dataset: string, over: Task = {}): Task => ({
  id: 30,
  dataset,
  recursive: false,
  naming_schema: SCHEMA,
  ...over,
})

// Snapshot tasks that already cover both sources, so a test about replication
// tasks does not also see snapshot task creates.
const SNAPSHOT_TASKS = [snapshotTask("fast/k8s"), snapshotTask("fast/nfs")]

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
  snapshotTasks: Task[] = SNAPSHOT_TASKS,
): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-replication-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const liveFile = path.join(dir, "live.json")
  fs.writeFileSync(liveFile, JSON.stringify(live))
  const snapshotFile = path.join(dir, "snapshot-tasks.json")
  fs.writeFileSync(snapshotFile, JSON.stringify(snapshotTasks))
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
  replication.create) echo '{}' ;;
  replication.update) echo '{}' ;;
  pool.snapshottask.query) cat '${snapshotFile}' ;;
  pool.snapshottask.create) echo '{}' ;;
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

const calledWith = (calls: string[], method: string): Record<string, any>[] =>
  calls
    .filter((call) => call.startsWith(`${method} `))
    .map((call) => JSON.parse(call.slice(call.indexOf("{"))))

needsAnsible(describe)("replication tasks", () => {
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
      also_include_naming_schema: [SCHEMA],
      encryption: true,
      encryption_inherit: true,
      auto: true,
      retention_policy: "SOURCE",
      schedule: { minute: "0", hour: "3" },
    })
    // zettarepl refuses to re-encrypt an encrypted source while sending its
    // properties, so only the encrypted fast/k8s sends none
    expect(made.map((c) => [c.target_dataset, c.properties])).toEqual([
      ["tank/replicas/fast-k8s", false],
      ["tank/replicas/fast-nfs", true],
    ])
    expect(result.output).toContain(
      "fast/nfs to tank/replicas/fast-nfs: created",
    )
  })

  it("adopts an equivalent task by source, target and schema, whatever its name", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/fast-k8s", { id: 3 }),
      task("fast/nfs", "tank/replicas/fast-nfs", { id: 4, name: "other" }),
    ])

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
    expect(result.output).not.toContain(
      "ENCRYPTION DRIFT: tank/replicas/fast-nfs",
    )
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

  it("corrects an adopted task that sends the properties of the encrypted source", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/fast-k8s", { id: 2, properties: true }),
      task("fast/nfs", "tank/replicas/fast-nfs", { id: 3 }),
    ])

    expect(result.status).toBe(0)
    expect(creates(result.calls)).toEqual([])
    expect(
      result.calls.filter((c) => c.startsWith("replication.update")),
    ).toEqual(['replication.update 2 {"properties": false}'])
    expect(result.output).toContain("corrected")
  })

  it("corrects the encryption settings of an adopted task and nothing else", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/fast-k8s", {
        id: 2,
        encryption: false,
        encryption_inherit: false,
      }),
      task("fast/nfs", "tank/replicas/fast-nfs", { id: 3 }),
    ])

    expect(result.status).toBe(0)
    expect(calledWith(result.calls, "replication.update")).toEqual([
      { encryption: true, encryption_inherit: true },
    ])
  })
})

needsAnsible(describe)("snapshot tasks of the replication sources", () => {
  it("creates a non-recursive task that allows empty snapshots for each source", () => {
    const result = runPlay(
      [
        task("fast/k8s", "tank/replicas/fast-k8s"),
        task("fast/nfs", "tank/replicas/fast-nfs"),
      ],
      ALL,
      [],
    )

    expect(result.status).toBe(0)
    const made = calledWith(result.calls, "pool.snapshottask.create")
    expect(made.map((c) => c.dataset)).toEqual(["fast/k8s", "fast/nfs"])
    expect(made[0]).toMatchObject({
      recursive: false,
      allow_empty: true,
      enabled: true,
      naming_schema: SCHEMA,
      lifetime_value: 2,
      lifetime_unit: "WEEK",
      schedule: { minute: "0", hour: "2" },
    })
  })

  it("leaves a source that already has a task for the schema alone", () => {
    const result = runPlay([], ALL, [snapshotTask("fast/nfs")])

    expect(result.status).toBe(0)
    expect(
      calledWith(result.calls, "pool.snapshottask.create").map(
        (c) => c.dataset,
      ),
    ).toEqual(["fast/k8s"])
    expect(result.output).toContain(
      "snapshot task of fast/nfs: exists, unchanged",
    )
  })

  it("is not satisfied by the driver's task on a child of the source", () => {
    const result = runPlay([], ALL, [
      snapshotTask("fast/nfs/pvc-b6a82b08-99a3-40f5-9276-61543616343c"),
      snapshotTask("fast/k8s", { naming_schema: "daily-%Y-%m-%d" }),
    ])

    expect(
      calledWith(result.calls, "pool.snapshottask.create").map(
        (c) => c.dataset,
      ),
    ).toEqual(["fast/k8s", "fast/nfs"])
  })

  it("does not create a task for a source that does not exist", () => {
    const result = runPlay(
      [],
      [
        "tank/replicas",
        "fast/k8s",
        "tank/replicas/fast-k8s",
        "tank/replicas/fast-nfs",
      ],
      [],
    )

    expect(
      calledWith(result.calls, "pool.snapshottask.create").map(
        (c) => c.dataset,
      ),
    ).toEqual(["fast/k8s"])
    expect(result.output).toContain("snapshot task of fast/nfs: not created")
  })
})
