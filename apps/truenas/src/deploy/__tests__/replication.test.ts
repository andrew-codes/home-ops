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

const task = (source: string, target: string, over: Task = {}): Task => ({
  id: 7,
  name: "someone's own name",
  direction: "PUSH",
  source_datasets: [source],
  target_dataset: target,
  naming_schema: [SCHEMA],
  ...over,
})

const ALL = ["fast/k8s", "fast/nfs", "tank/replicas/k8s", "tank/replicas/nfs"]

// Runs tasks/replication.yml against a stand-in midclt that prints the given
// live tasks and datasets and logs every call. Needs ansible-playbook.
const runPlay = (live: Task[], datasets = ALL): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-replication-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const liveFile = path.join(dir, "live.json")
  fs.writeFileSync(liveFile, JSON.stringify(live))
  const datasetFile = path.join(dir, "datasets.json")
  fs.writeFileSync(datasetFile, JSON.stringify(datasets.map((id) => ({ id }))))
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

describe("replication tasks", () => {
  it("creates both recursive replications on a host that has none", () => {
    const result = runPlay([])

    expect(result.status).toBe(0)
    const made = creates(result.calls)
    expect(made.map((c) => [c.source_datasets, c.target_dataset])).toEqual([
      [["fast/k8s"], "tank/replicas/k8s"],
      [["fast/nfs"], "tank/replicas/nfs"],
    ])
    expect(made[0]).toMatchObject({
      direction: "PUSH",
      transport: "LOCAL",
      recursive: true,
      naming_schema: [SCHEMA],
      auto: true,
      retention_policy: "SOURCE",
      schedule: { minute: "0", hour: "3" },
    })
    expect(result.output).toContain("fast/nfs to tank/replicas/nfs: created")
  })

  it("adopts an equivalent task by source, target and schema, whatever its name", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/k8s", { id: 3 }),
      task("fast/nfs", "tank/replicas/nfs", { id: 4, name: "other" }),
    ])

    expect(result.status).toBe(0)
    expect(creates(result.calls)).toEqual([])
    expect(result.output).toContain("exists (task someone's own name)")
    expect(result.output).toMatch(/changed=0\b/)
  })

  it("creates only the one that is missing", () => {
    const result = runPlay([task("fast/k8s", "tank/replicas/k8s")])

    expect(result.status).toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/nfs",
    ])
  })

  it("fails without a second task when the same pair has another schema", () => {
    const result = runPlay([
      task("fast/k8s", "tank/replicas/k8s", {
        naming_schema: ["daily-%Y-%m-%d"],
      }),
    ])

    expect(result.status).not.toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/nfs",
    ])
    expect(result.output).toContain("not created")
  })

  it("does not create a task whose source dataset is missing", () => {
    const result = runPlay(
      [],
      ["fast/k8s", "tank/replicas/k8s", "tank/replicas/nfs"],
    )

    expect(result.status).toBe(0)
    expect(creates(result.calls).map((c) => c.target_dataset)).toEqual([
      "tank/replicas/k8s",
    ])
    expect(result.output).toContain("source fast/nfs does not exist")
  })
})
