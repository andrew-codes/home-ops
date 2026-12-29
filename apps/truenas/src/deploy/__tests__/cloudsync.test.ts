import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

import { syncBuckets } from "../../../scripts/b2-sync-key"
import { takeCall } from "../../../testing/take-call"

const deploy = path.join(__dirname, "..")
const repository = path.join(deploy, "..", "..", "..", "..")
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
  // the arguments of every midclt the play started
  commandLines: string
  // files left in the TMPDIR the play ran with
  leftovers: string[]
  // contents of every file Ansible copied to the host, when run with staged
  staged: string[]
}

type Options = {
  // one tasks file, or the whole license-backup.yml playbook
  tasks: "datasets" | "cloudsync" | "credentials" | "license-backup"
  // what sharing.nfs.query returns; none by default
  shares?: Task[]
  // what cloudsync.query returns; defaults to the converged host
  live?: Task[]
  credentials?: string
  datasets?: string
  // extra vars for the play, e.g. a different task list
  vars?: Record<string, unknown>
  extraArgs?: string[]
  // environment for the play, e.g. the B2 key from 1Password
  env?: Record<string, string>
  // make the credential create and update calls fail, printing the payload
  failWrites?: boolean
  // make cloudsync.update fail for this task id, as TrueNAS does when it
  // refuses a payload
  failUpdateId?: number
  // run through the staging connection, which keeps a copy of each file
  // Ansible copies to the host
  staged?: boolean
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
  const commandLines = path.join(dir, "command-lines.log")
  const live = path.join(dir, "cloudsync.json")
  fs.writeFileSync(live, JSON.stringify(options.live ?? converged()))
  const shares = path.join(dir, "shares.json")
  fs.writeFileSync(shares, JSON.stringify(options.shares ?? []))
  const vars = path.join(dir, "vars.json")
  fs.writeFileSync(
    vars,
    JSON.stringify({
      ...options.vars,
      ...(options.staged ? { ansible_connection: "staging" } : {}),
    }),
  )
  const staged = path.join(dir, "staged")
  fs.mkdirSync(staged)
  const fixture = (name: string) => path.join(fixtures, `${name}.json`)
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
${takeCall(log, commandLines)}
case "$1" in
  cloudsync.query) cat '${live}' ;;
  cloudsync.credentials.query) cat '${fixture(options.credentials ?? "cloudsync_credentials")}' ;;
  pool.dataset.query) cat '${fixture(options.datasets ?? "datasets_all")}' ;;
  cloudsync.update)
    ${options.failUpdateId !== undefined ? `[ "$2" = '${options.failUpdateId}' ] && { echo "[EINVAL] refused" >&2; exit 1; }` : ":"}
    echo '{}' ;;
  cloudsync.create|pool.dataset.create|sharing.nfs.create) echo '{}' ;;
  sharing.nfs.query) cat '${shares}' ;;
  system.version) echo TrueNAS-27.0.0 ;;
  service.query) echo '[{"service":"nfs","enable":true,"state":"RUNNING"}]' ;;
  cloudsync.credentials.create|cloudsync.credentials.update)
    ${options.failWrites ? `echo "failed: $call" >&2; exit 1` : "echo '{}'"} ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const written = path.join(dir, "play.yml")
  const playbook =
    options.tasks === "license-backup"
      ? path.join(deploy, "license-backup.yml")
      : written
  fs.writeFileSync(
    written,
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
  const tmpdir = path.join(dir, "tmpdir")
  fs.mkdirSync(tmpdir)
  const baseEnv = { ...process.env }
  delete baseEnv.TRUENAS_B2_KEY_ID
  delete baseEnv.TRUENAS_B2_KEY
  const result = spawnSync(
    "ansible-playbook",
    [
      playbook,
      // the playbook's own `hosts: all` and ssh, turned to this computer
      ...(options.tasks === "license-backup"
        ? ["-i", "localhost,", "-e", "ansible_connection=local"]
        : []),
      "-e",
      `@${vars}`,
      ...(options.extraArgs ?? []),
    ],
    {
      encoding: "utf8",
      env: {
        ...baseEnv,
        ...options.env,
        TMPDIR: tmpdir,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
        ANSIBLE_CONNECTION_PLUGINS: path.join(
          repository,
          "packages",
          "ansible",
          "testing",
          "connection_plugins",
        ),
        STAGED_FILES: staged,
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
    commandLines: fs.existsSync(commandLines)
      ? fs.readFileSync(commandLines, "utf8")
      : "",
    leftovers: fs.readdirSync(tmpdir),
    staged: fs
      .readdirSync(staged)
      .map((name) => fs.readFileSync(path.join(staged, name), "utf8")),
  }
}

const writes = (calls: string[]): string[] =>
  calls.filter((call) => /\.(create|update)\b/.test(call.split(" ")[0]))

const payload = (call: string): Record<string, unknown> =>
  JSON.parse(call.slice(call.indexOf("{")))

needsAnsible(describe)("dataset tasks", () => {
  it("creates only the datasets that are missing", () => {
    const result = runPlay({ tasks: "datasets", datasets: "datasets_some" })

    expect(result.status).toBe(0)
    const creates = writes(result.calls)
    expect(creates).toHaveLength(10)
    expect(creates.map(payload)).toContainEqual({
      name: "tank/backups/home-assistant",
      create_ancestors: true,
    })
    expect(creates.map(payload)).toContainEqual({
      name: "fast/nfs",
      create_ancestors: true,
      compression: "LZ4",
      atime: "OFF",
    })
    // a parent is created before its child, so it keeps its own properties
    const names = creates.map((call) => payload(call).name)
    expect(names.indexOf("fast/nfs")).toBeLessThan(
      names.indexOf("fast/nfs/home-assistant-config"),
    )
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

needsAnsible(describe)("cloud sync convergence", () => {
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

  // Intent (the license backup's off-site check reads one bucket): a bucket set
  // for the other tasks does not move the license backup's copies.
  it.each([
    { license: "exists", creates: [] },
    { license: "is missing", creates: ["smith-simms-family-truenas"] },
  ])(
    "moves the other tasks, not the license backup's, to another bucket when its task $license",
    ({ license, creates }) => {
      const live = converged().filter(
        (task) =>
          license === "exists" || task.path !== "/mnt/tank/backups/license-db",
      )
      const result = runPlay({
        tasks: "cloudsync",
        live,
        vars: { truenas_cloudsync_bucket: "another-bucket" },
      })

      expect(result.status).toBe(0)
      const bucketsOf = (method: string) =>
        writes(result.calls)
          .filter((call) => call.startsWith(method))
          .map(
            (call) =>
              (payload(call).attributes as Record<string, unknown>).bucket,
          )
      expect(bucketsOf("cloudsync.update")).toEqual(
        Array(5).fill("another-bucket"),
      )
      expect(bucketsOf("cloudsync.create")).toEqual(creates)
    },
  )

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

  // Intent (the review's answered question, "skip staging folders; change the NAS
  // sync"): the license backup's unfinished folders are not uploaded, and what
  // the task already excluded stays excluded.
  it("adds the license backup's exclusion and keeps the task's own", () => {
    const live = converged()
    live[5].exclude = ["/tmp/**"]

    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).toBe(0)
    expect(writes(result.calls).map(payload)).toEqual([
      { exclude: ["/tmp/**", "/.*.partial/**"] },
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
          exclude: null,
          schedule: { minute: "0", hour: "0", dom: "*", month: "*", dow: "*" },
        },
      },
    })

    expect(result.status).toBe(0)
    const updates = writes(result.calls)
    expect(updates).toHaveLength(6)
    expect(updates.map(payload)).toEqual(Array(6).fill({ transfers: 8 }))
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

  it("keeps snapshot off for the replicas task and does not force it on", () => {
    const result = runPlay({ tasks: "cloudsync" })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
  })

  it("reverts a snapshot the UI turned on for the replicas task", () => {
    const live = converged()
    live[3].snapshot = true
    const result = runPlay({ tasks: "cloudsync", live })

    expect(result.status).toBe(0)
    expect(writes(result.calls).map(payload)).toEqual([{ snapshot: false }])
  })

  it("creates the replicas task without a snapshot", () => {
    const live = converged().filter((task) => task.id !== 4)
    const result = runPlay({
      tasks: "cloudsync",
      live,
      vars: {
        truenas_cloudsync_tasks: [
          {
            description: "Backblaze B2 - /mnt/tank/replicas",
            path: "/mnt/tank/replicas",
            folder: "replicas",
            snapshot: false,
            schedule: { minute: "15", hour: "5" },
          },
        ],
      },
    })

    expect(result.status).toBe(0)
    expect(payload(writes(result.calls)[0])).toMatchObject({ snapshot: false })
  })

  it("tries every task when one update fails, then fails the play", () => {
    const live = converged()
    live.forEach((task) => (task.enabled = false))
    const result = runPlay({ tasks: "cloudsync", live, failUpdateId: 4 })

    expect(result.status).not.toBe(0)
    // all six were attempted, not just the ones before the failure
    expect(writes(result.calls)).toHaveLength(6)
    expect(result.output).toContain("could not be written")
    expect(result.output).toContain("/mnt/tank/replicas")
    expect(result.output).toContain("[EINVAL] refused")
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
      "/mnt/tank/backups/time-machine/mba-13: would be updated (snapshot)",
    )
  })
})

needsAnsible(describe)("cloud sync duplicate guards", () => {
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

// Source: a deploy applies a Backblaze key only when it reaches every bucket the
// play uploads to, so the check and the play have to pick the same buckets.
needsAnsible(describe)("the buckets the key check covers", () => {
  const { truenas_cloudsync_defaults: defaults } = parse(
    fs.readFileSync(path.join(deploy, "vars", "cloudsync.yml"), "utf8"),
  )
  const task = (name: string) => ({
    description: name,
    path: `/mnt/tank/${name}`,
    folder: name,
    schedule: { minute: "0", hour: "1" },
  })

  it.each([
    ["one that all tasks share", { bucket: "shared-bucket" }, "shared-bucket"],
    ["truenas/b2-bucket", {}, "bucket-from-1password"],
  ])(
    "are the play's, with a task's own bucket and %s",
    (_name, shared, bucket) => {
      const vars = {
        truenas_cloudsync_bucket: "bucket-from-1password",
        truenas_cloudsync_defaults: { ...defaults, ...shared },
        truenas_cloudsync_tasks: [
          task("one"),
          { ...task("two"), bucket: "own-bucket" },
        ],
      }
      const result = runPlay({ tasks: "cloudsync", live: [], vars })

      const uploaded = writes(result.calls).map(
        (call) => (payload(call).attributes as { bucket: string }).bucket,
      )
      expect(uploaded).toEqual([bucket, "own-bucket"])
      expect(
        syncBuckets(
          { ...vars, truenas_cloudsync_bucket: "bucket-in-the-vars" },
          "bucket-from-1password",
        ),
      ).toEqual(uploaded)
    },
  )
})

needsAnsible(describe)("cloud credential from 1Password", () => {
  const b2 = {
    TRUENAS_B2_KEY_ID: "fake-key-id-0001",
    TRUENAS_B2_KEY: "fake-app-key-0001-do-not-print",
  }
  const secrets = [
    "fake-key-id-0001",
    "fake-app-key-0001-do-not-print",
    "fake-key-id-0002",
    "fake-app-key-0002-do-not-print",
  ]
  // Neither in the output nor in the process list of the NAS.
  const expectNoSecrets = (result: Result) => {
    expect(result.commandLines).toContain("cloudsync.credentials.")
    secrets.forEach((secret) => {
      expect(result.output).not.toContain(secret)
      expect(result.commandLines).not.toContain(secret)
    })
  }

  it("creates the credential when it does not exist", () => {
    const result = runPlay({
      tasks: "credentials",
      credentials: "cloudsync_credentials_none",
      env: b2,
    })

    expect(result.status).toBe(0)
    const calls = writes(result.calls)
    expect(calls).toHaveLength(1)
    expect(calls[0].startsWith("cloudsync.credentials.create {")).toBe(true)
    expect(payload(calls[0])).toEqual({
      name: "Backblaze B2",
      provider: {
        type: "B2",
        account: "fake-key-id-0001",
        key: "fake-app-key-0001-do-not-print",
      },
    })
    expect(result.output).toContain("Backblaze B2: created")
    expectNoSecrets(result)
    expect(result.leftovers).toEqual([])
  })

  it("changes nothing when the credential matches 1Password", () => {
    const result = runPlay({
      tasks: "credentials",
      credentials: "cloudsync_credentials_b2",
      env: b2,
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain("Backblaze B2: unchanged")
    expect(result.output).toMatch(/changed=0\b/)
    expectNoSecrets(result)
  })

  it.each([
    [
      "key",
      {
        TRUENAS_B2_KEY_ID: "fake-key-id-0001",
        TRUENAS_B2_KEY: "fake-app-key-0002-do-not-print",
      },
    ],
    [
      "account",
      {
        TRUENAS_B2_KEY_ID: "fake-key-id-0002",
        TRUENAS_B2_KEY: "fake-app-key-0001-do-not-print",
      },
    ],
  ])("updates the credential when the %s drifted", (_name, env) => {
    const result = runPlay({
      tasks: "credentials",
      credentials: "cloudsync_credentials_b2",
      env,
    })

    expect(result.status).toBe(0)
    const calls = writes(result.calls)
    expect(calls).toHaveLength(1)
    expect(calls[0].startsWith("cloudsync.credentials.update 3 {")).toBe(true)
    expect(payload(calls[0])).toEqual({
      name: "Backblaze B2",
      provider: {
        type: "B2",
        account: env.TRUENAS_B2_KEY_ID,
        key: env.TRUENAS_B2_KEY,
      },
    })
    expect(result.output).toContain("Backblaze B2: updated")
    expectNoSecrets(result)
    expect(result.leftovers).toEqual([])
  })

  // A deploy killed while Ansible stages a file leaves it on the computer that
  // ran it and on the NAS.
  it("stages no file that holds the key", () => {
    const result = runPlay({
      tasks: "credentials",
      credentials: "cloudsync_credentials_none",
      env: b2,
      staged: true,
    })

    expect(result.status).toBe(0)
    expect(payload(writes(result.calls)[0])).toEqual({
      name: "Backblaze B2",
      provider: {
        type: "B2",
        account: "fake-key-id-0001",
        key: "fake-app-key-0001-do-not-print",
      },
    })
    // The unpipelined tasks stage their modules, so an empty list would mean
    // the staging connection never ran.
    expect(result.staged).not.toEqual([])
    secrets.forEach((secret) =>
      result.staged.forEach((file) => expect(file).not.toContain(secret)),
    )
    expect(result.leftovers).toEqual([])
  })

  it("hides the secrets and leaves no file when midclt fails", () => {
    const result = runPlay({
      tasks: "credentials",
      credentials: "cloudsync_credentials_none",
      env: b2,
      failWrites: true,
    })

    expect(result.status).not.toBe(0)
    expectNoSecrets(result)
    expect(result.leftovers).toEqual([])
  })

  it("skips with a message when 1Password has no key", () => {
    const result = runPlay({ tasks: "credentials" })

    expect(result.status).toBe(0)
    expect(result.calls).toEqual([])
    expect(result.output).toContain("Skipping the cloud credential")
  })

  it("only reads under --check", () => {
    const result = runPlay({
      tasks: "credentials",
      credentials: "cloudsync_credentials_none",
      env: b2,
      extraArgs: ["--check"],
    })

    expect(result.status).toBe(0)
    expect(result.calls).toHaveLength(1)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain("Backblaze B2: created")
    expectNoSecrets(result)
  })
})

// Intent: the captain's choice of a separate backup folder, made by one deploy
// step that first says what would change and stops before a write when something
// unexpected would.
describe("license database backup on TrueNAS", () => {
  const node = "192.0.2.10"
  const folder = "/mnt/tank/backups/license-db"
  const share = {
    id: 3,
    path: folder,
    hosts: [node],
    networks: [],
    maproot_user: "root",
    maproot_group: "root",
    mapall_user: null,
    mapall_group: null,
    enabled: true,
    ro: false,
    security: [],
  }
  const others = () => converged().filter((task) => task.path !== folder)
  const onNas = (apply: boolean, options: Partial<Options> = {}) =>
    runPlay({
      tasks: "license-backup",
      datasets: "datasets_some",
      live: others(),
      ...options,
      vars: { observability_host: node, truenas_license_backup_apply: apply },
    })
  // the whole play would update this task
  const drifted = () => {
    const live = others()
    live[0].enabled = false
    return live
  }

  it("only says what it would make when checking", () => {
    const result = onNas(false, { live: drifted() })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain("tank/backups/license-db: would be created")
    expect(result.output).toContain(
      `NFS share ${folder}: would be created for ${node}`,
    )
    expect(result.output).toContain(`${folder}: would be created`)
    expect(result.output).not.toContain("time-machine")
  })

  it("makes the dataset, the share for the node and the sync task, and nothing else", () => {
    const result = onNas(true, { live: drifted() })

    expect(result.status).toBe(0)
    const calls = writes(result.calls)
    expect(calls.map((call) => call.split(" ")[0])).toEqual([
      "pool.dataset.create",
      "sharing.nfs.create",
      "cloudsync.create",
    ])
    expect(payload(calls[0])).toEqual({
      name: "tank/backups/license-db",
      create_ancestors: true,
    })
    expect(payload(calls[1])).toEqual({
      path: folder,
      comment: "License database backup, written by the Kubernetes node",
      hosts: [node],
      networks: [],
      maproot_user: "root",
      maproot_group: "root",
      ro: false,
      enabled: true,
    })
    expect(payload(calls[2])).toMatchObject({
      path: folder,
      attributes: {
        bucket: "smith-simms-family-truenas",
        folder: "license-db",
      },
      exclude: ["/.*.partial/**"],
      schedule: { hour: "6" },
    })
  })

  it("changes nothing when all three exist", () => {
    const result = onNas(true, {
      datasets: "datasets_all",
      live: converged(),
      shares: [share],
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain("tank/backups/license-db: exists")
    expect(result.output).toContain(`NFS share ${folder}: exists, unchanged`)
    expect(result.output).toContain(`${folder}: unchanged`)
  })

  it.each([
    ["is open to every host", { hosts: [] }, "allowed are everyone"],
    ["is disabled", { enabled: false }, "it is disabled"],
    ["is read-only", { ro: true }, "it is read-only"],
    ["takes Kerberos only", { security: ["KRB5"] }, "not offer SYS security"],
  ])("writes nothing when the share %s", (_name, drift, said) => {
    const result = onNas(true, { shares: [{ ...share, ...drift }] })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(said)
    expect(writes(result.calls)).toEqual([])
  })

  it.each([
    ["leaves out the dated folders", { exclude: ["/.*.partial/**", "/2*/**"] }],
    ["takes only some files", { include: ["/SHA256SUMS"] }],
    ["encrypts what it uploads", { encryption: true }],
  ])("writes nothing when the sync task %s", (_name, drift) => {
    const live = converged()
    Object.assign(live[5], drift)
    const result = onNas(true, { live })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("filters or encryption of its own")
    expect(writes(result.calls)).toEqual([])
  })

  it("writes nothing when the sync task exists and differs", () => {
    const live = converged()
    live[5].attributes.folder = "somewhere-else"
    const result = onNas(true, { live })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "exists and differs in attributes, and this run only creates",
    )
    expect(writes(result.calls)).toEqual([])
  })
})
