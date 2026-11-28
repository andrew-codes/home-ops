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

type Task = Record<string, any>

type Result = {
  status: number | null
  output: string
  // every `midclt call` the play made, one line per call
  calls: string[]
}

type Options = {
  tasks: "datasets" | "cloudsync"
  // what cloudsync.query returns; defaults to the converged host
  live?: Task[]
  credentials?: string
  datasets?: string
  // extra vars for the play, e.g. a different task list
  vars?: Record<string, unknown>
  extraArgs?: string[]
}

const converged = (): Task[] =>
  JSON.parse(
    fs.readFileSync(path.join(fixtures, "cloudsync_converged.json"), "utf8"),
  )

// Runs one of the cloud sync task files against a stand-in midclt that prints
// the recorded fixtures and logs every call, so the play runs as it does on the
// NAS except that nothing is written. Needs ansible-playbook.
const runPlay = (options: Options): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-cloudsync-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const live = path.join(dir, "cloudsync.json")
  fs.writeFileSync(live, JSON.stringify(options.live ?? converged()))
  const vars = path.join(dir, "vars.json")
  fs.writeFileSync(vars, JSON.stringify(options.vars ?? {}))
  const fixture = (name: string) => path.join(fixtures, `${name}.json`)
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
echo "$*" >> '${log}'
case "$1" in
  cloudsync.query) cat '${live}' ;;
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
    [playbook, "-e", `@${vars}`, ...(options.extraArgs ?? [])],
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

describe("cloud sync convergence", () => {
  it("is a no-op on a host that already matches the definitions", () => {
    const result = runPlay({ tasks: "cloudsync" })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toMatch(/changed=0\b/)
    expect(result.output).toContain(
      "/mnt/tank/backups/home-assistant: unchanged",
    )
  })

  it("never prints the credential secrets cloudsync.query returns", () => {
    const drifted = converged()
    drifted[0].direction = "PULL"
    const result = runPlay({ tasks: "cloudsync", live: drifted })

    expect(result.status).toBe(0)
    expect(result.output).not.toContain("fake-secret-key-do-not-print")
    expect(result.output).not.toContain("fake-account-id")
  })

  // each managed field of the mba-13 task, drifted on the host: exactly one
  // update that carries only that field
  const drift: [string, (task: Task) => void, Record<string, unknown>][] = [
    ["direction", (t) => (t.direction = "PULL"), { direction: "PUSH" }],
    [
      "transfer_mode",
      (t) => (t.transfer_mode = "COPY"),
      { transfer_mode: "SYNC" },
    ],
    ["snapshot", (t) => (t.snapshot = false), { snapshot: true }],
    ["enabled", (t) => (t.enabled = false), { enabled: true }],
    [
      "follow_symlinks",
      (t) => (t.follow_symlinks = true),
      { follow_symlinks: false },
    ],
    [
      "create_empty_src_dirs",
      (t) => (t.create_empty_src_dirs = true),
      { create_empty_src_dirs: false },
    ],
    ["args", (t) => (t.args = "--fast-list"), { args: "" }],
    ["credentials", (t) => (t.credentials.id = 99), { credentials: 3 }],
    [
      "bucket",
      (t) => (t.attributes.bucket = "old-bucket"),
      {
        attributes: {
          bucket: "smith-simms-family-truenas",
          folder: "tm-mba-13",
        },
      },
    ],
    [
      "folder",
      (t) => (t.attributes.folder = "old-folder"),
      {
        attributes: {
          bucket: "smith-simms-family-truenas",
          folder: "tm-mba-13",
        },
      },
    ],
    [
      "schedule hour",
      (t) => (t.schedule.hour = "6"),
      {
        schedule: { minute: "0", hour: "4", dom: "*", month: "*", dow: "*" },
      },
    ],
    [
      "schedule weekday",
      (t) => (t.schedule.dow = "1"),
      {
        schedule: { minute: "0", hour: "4", dom: "*", month: "*", dow: "*" },
      },
    ],
  ]

  it.each(drift)(
    "corrects drift in %s with one update",
    (_name, mutate, fix) => {
      const live = converged()
      mutate(live[0])
      const result = runPlay({ tasks: "cloudsync", live })

      expect(result.status).toBe(0)
      const calls = writes(result.calls)
      expect(calls).toHaveLength(1)
      expect(calls[0].startsWith("cloudsync.update 1 ")).toBe(true)
      expect(payload(calls[0])).toEqual(fix)
      expect(result.output).toMatch(/changed=1\b/)

      // the second run, on the corrected host, changes nothing
      const corrected = converged()
      expect(
        writes(runPlay({ tasks: "cloudsync", live: corrected }).calls),
      ).toEqual([])
    },
  )

  it("moves the Home Assistant task from 06:00 to 07:00", () => {
    const live = converged()
    live[4].schedule.hour = "6"
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).toBe(0)
    expect(writes(result.calls).map(payload)).toEqual([
      { schedule: { minute: "0", hour: "7", dom: "*", month: "*", dow: "*" } },
    ])
  })

  it("manages transfers once the vars set them", () => {
    const result = runPlay({
      tasks: "cloudsync",
      vars: {
        truenas_cloudsync_defaults: {
          direction: "PUSH",
          transfer_mode: "SYNC",
          snapshot: true,
          enabled: true,
          follow_symlinks: false,
          create_empty_src_dirs: false,
          args: "",
          transfers: 8,
          schedule: { minute: "0", hour: "0", dom: "*", month: "*", dow: "*" },
        },
      },
    })

    expect(result.status).toBe(0)
    const updates = writes(result.calls)
    expect(updates).toHaveLength(5)
    expect(updates.map(payload)).toEqual(Array(5).fill({ transfers: 8 }))
  })

  it("leaves a folder alone when the vars do not know it", () => {
    const live = converged()
    live[2].attributes.folder = "whatever-the-ui-says"
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
  })

  it("creates a missing task with every field from the vars", () => {
    const live = converged().filter((task) => task.id !== 1)
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).toBe(0)
    const calls = writes(result.calls)
    expect(calls).toHaveLength(1)
    expect(calls[0].startsWith("cloudsync.create ")).toBe(true)
    expect(payload(calls[0])).toEqual({
      description: "Backblaze B2 - /mnt/tank/backups/time-machine/mba-13",
      path: "/mnt/tank/backups/time-machine/mba-13",
      credentials: 3,
      attributes: {
        bucket: "smith-simms-family-truenas",
        folder: "tm-mba-13",
      },
      schedule: { minute: "0", hour: "4", dom: "*", month: "*", dow: "*" },
      direction: "PUSH",
      transfer_mode: "SYNC",
      snapshot: true,
      enabled: true,
      follow_symlinks: false,
      create_empty_src_dirs: false,
      args: "",
    })
    expect(result.output).toContain("time-machine/mba-13: created")
  })

  it("refuses to create a task whose folder is not known", () => {
    const live = converged().filter((task) => task.id !== 5)
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("has no folder in the vars")
    expect(writes(result.calls)).toEqual([])
  })

  it("never gives a PBS path a snapshot", () => {
    const pbs = {
      description: "Backblaze B2 - /mnt/tank/pbs/datastore",
      path: "/mnt/tank/pbs/datastore",
      folder: "pbs",
      schedule: { minute: "0", hour: "3" },
    }
    const result = runPlay({
      tasks: "cloudsync",
      vars: { truenas_cloudsync_tasks: [pbs] },
      live: [],
    })

    expect(result.status).toBe(0)
    const calls = writes(result.calls)
    expect(calls).toHaveLength(1)
    expect(payload(calls[0])).toMatchObject({ snapshot: false })
  })

  it("stops when the credential does not exist", () => {
    const result = runPlay({
      tasks: "cloudsync",
      credentials: "cloudsync_credentials_none",
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No cloud credential named")
    expect(writes(result.calls)).toEqual([])
  })

  it("reads state and writes nothing under --check", () => {
    const live = converged()
    live[0].snapshot = false
    const result = runPlay({
      tasks: "cloudsync",
      live,
      extraArgs: ["--check"],
    })

    expect(result.status).toBe(0)
    expect(result.calls.length).toBeGreaterThan(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain(
      "/mnt/tank/backups/time-machine/mba-13: updated (snapshot)",
    )
  })
})

describe("cloud sync duplicate guards", () => {
  it("fails when two live tasks share a description", () => {
    const live = converged()
    live.push({ ...live[0], id: 9 })
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("2 cloud sync tasks are named")
    expect(writes(result.calls)).toEqual([])
  })

  it("fails when the task with a description has another path", () => {
    const live = converged()
    live[0].path = "/mnt/tank/elsewhere"
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("exists with the path /mnt/tank/elsewhere")
    expect(writes(result.calls)).toEqual([])
  })

  it("fails when another description already claims the path", () => {
    const live = converged()
    live[0].description = "Time Machine, renamed in the UI"
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "is already used by the task named Time Machine, renamed in the UI",
    )
    expect(writes(result.calls)).toEqual([])
  })

  it("fails when the vars list a path twice", () => {
    const task = {
      description: "Backblaze B2 - one",
      path: "/mnt/tank/a",
      folder: "a",
      schedule: { minute: "0", hour: "1" },
    }
    const result = runPlay({
      tasks: "cloudsync",
      live: [],
      vars: {
        truenas_cloudsync_tasks: [
          task,
          { ...task, description: "Backblaze B2 - two" },
        ],
      },
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("path /mnt/tank/a is in the vars twice")
    expect(writes(result.calls)).toEqual([])
  })
})
