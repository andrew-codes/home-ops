import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const deploy = path.join(__dirname, "..")
const fixtures = path.join(__dirname, "fixtures")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Result = {
  status: number | null
  output: string
  // every `midclt call` the play made, one line per call
  calls: string[]
}

type Options = {
  tasks: "datasets" | "cloudsync" | "cloudsync_snapshot"
  cloudsync?: string
  credentials?: string
  datasets?: string
  extraArgs?: string[]
}

// Runs one of the cloud sync task files against a stand-in midclt that prints
// the recorded fixtures and logs every call, so the play runs as it does on the
// NAS except that nothing is written. Needs ansible-playbook.
const runPlay = (options: Options): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-cloudsync-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const fixture = (name = "") => path.join(fixtures, `${name}.json`)
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
echo "$*" >> '${log}'
case "$1" in
  cloudsync.query) cat '${fixture(options.cloudsync ?? "cloudsync_off")}' ;;
  cloudsync.credentials.query) cat '${fixture(options.credentials ?? "cloudsync_credentials")}' ;;
  pool.dataset.query) cat '${fixture(options.datasets ?? "datasets_all")}' ;;
  cloudsync.create|cloudsync.update|pool.dataset.create) echo '{}' ;;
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
    - ${path.join(deploy, "vars", "cloudsync.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", `${options.tasks}.yml`)}
`,
  )
  const result = spawnSync(
    "ansible-playbook",
    [playbook, ...(options.extraArgs ?? [])],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
      },
    },
  )
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : []
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
  }
}

const writes = (calls: string[]): string[] =>
  calls.filter((call) => /\.(create|update)\b/.test(call.split(" ")[0]))

const payload = (call: string): Record<string, unknown> =>
  JSON.parse(call.slice(call.indexOf("{")))

describe("dataset tasks", () => {
  it("creates only the datasets that are missing", () => {
    const result = runPlay({ tasks: "datasets", datasets: "datasets_some" })

    expect(result.status).toBe(0)
    const creates = writes(result.calls)
    expect(creates).toHaveLength(4)
    expect(creates.map(payload)).toContainEqual({
      name: "tank/backups/home-assistant",
      create_ancestors: true,
    })
    expect(result.output).toContain("tank/replicas: exists, unchanged")
    expect(result.output).toContain("tank/backups/home-assistant: created")
  })

  it("changes nothing when every dataset exists", () => {
    const result = runPlay({ tasks: "datasets" })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toMatch(/changed=0\b/)
  })
})

describe("cloud sync scaffold", () => {
  it("turns on snapshot and moves only the Home Assistant task to 07:00", () => {
    const result = runPlay({ tasks: "cloudsync" })

    expect(result.status).toBe(0)
    const updates = writes(result.calls)
    expect(updates).toHaveLength(5)
    expect(updates).toContain('cloudsync.update 1 {"snapshot": true}')
    const homeAssistant = payload(
      updates.find((call) => call.startsWith("cloudsync.update 4 "))!,
    )
    expect(homeAssistant).toEqual({
      snapshot: true,
      schedule: {
        minute: "0",
        hour: "7",
        dom: "*",
        month: "*",
        dow: "*",
      },
    })
    expect(updates.filter((call) => call.includes("schedule"))).toHaveLength(1)
    expect(result.output).toContain(
      "/mnt/tank/backups/home-assistant: updated (snapshot, schedule)",
    )
  })

  it("changes nothing when the tasks already match", () => {
    const result = runPlay({
      tasks: "cloudsync",
      cloudsync: "cloudsync_current",
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toMatch(/changed=0\b/)
  })

  it("creates a missing task from the bucket and the named credential", () => {
    const result = runPlay({
      tasks: "cloudsync",
      cloudsync: "cloudsync_partial",
      extraArgs: ["-e", "truenas_cloudsync_bucket=my-bucket"],
    })

    expect(result.status).toBe(0)
    const creates = writes(result.calls).filter((call) =>
      call.startsWith("cloudsync.create"),
    )
    expect(creates).toHaveLength(4)
    const homeAssistant = payload(
      creates.find((call) => call.includes("home-assistant"))!,
    )
    expect(homeAssistant).toMatchObject({
      credentials: 3,
      attributes: { bucket: "my-bucket", folder: "backups/home-assistant" },
      direction: "PUSH",
      transfer_mode: "SYNC",
      snapshot: true,
      schedule: { minute: "0", hour: "7", dom: "*", month: "*", dow: "*" },
    })
  })

  it("refuses to create a task without a bucket", () => {
    const result = runPlay({
      tasks: "cloudsync",
      cloudsync: "cloudsync_partial",
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Set truenas_cloudsync_bucket")
    expect(writes(result.calls)).toEqual([])
  })

  it("refuses to create a task when the credential does not exist", () => {
    const result = runPlay({
      tasks: "cloudsync",
      cloudsync: "cloudsync_partial",
      credentials: "cloudsync_credentials_none",
      extraArgs: ["-e", "truenas_cloudsync_bucket=my-bucket"],
    })

    expect(result.status).not.toBe(0)
    expect(writes(result.calls)).toEqual([])
  })

  it("reads state and writes nothing under --check", () => {
    const result = runPlay({ tasks: "cloudsync", extraArgs: ["--check"] })

    expect(result.status).toBe(0)
    expect(result.calls.length).toBeGreaterThan(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain(
      "/mnt/tank/backups/home-assistant: updated (snapshot, schedule)",
    )
  })
})

describe("cloud sync snapshot sweep", () => {
  it("enables snapshot on every non-PBS push task and skips the rest", () => {
    const result = runPlay({
      tasks: "cloudsync_snapshot",
      cloudsync: "cloudsync_mixed",
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls).sort()).toEqual([
      'cloudsync.update 1 {"snapshot": true}',
      'cloudsync.update 2 {"snapshot": true}',
      'cloudsync.update 3 {"snapshot": true}',
      'cloudsync.update 4 {"snapshot": true}',
      'cloudsync.update 5 {"snapshot": true}',
    ])
    expect(result.output).toContain("/mnt/tank/pbs/datastore: skip (PBS)")
    expect(result.output).toContain(
      "/mnt/tank/media: skip (not a push copy or sync)",
    )
    expect(result.output).toContain(
      "/mnt/tank/restore: skip (not a push copy or sync)",
    )
  })

  it("changes nothing when every task already takes a snapshot", () => {
    const result = runPlay({
      tasks: "cloudsync_snapshot",
      cloudsync: "cloudsync_current",
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain("/mnt/tank/replicas: already on, unchanged")
  })
})
