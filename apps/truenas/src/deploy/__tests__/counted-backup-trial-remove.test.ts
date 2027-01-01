// Source: the choice to stop the counted backup trial and remove its leftovers
// from the NAS, and nothing else there.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const script = path.join(
  __dirname,
  "..",
  "files",
  "counted-backup-trial-remove.py",
)
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// A stand-in midclt over state.json. A cron job's run removes the empty folder.
const midclt = `#!/usr/bin/env python3
import json, os, sys
root = os.path.dirname(os.path.realpath(__file__))
state = json.load(open(f"{root}/state.json"))
args = [a for a in sys.argv[2:] if a != "-j"]
method, args = args[0], [json.loads(a) if a[:1] in '[{' or a.isdigit() else a for a in args[1:]]
answer = None
tables = {"cloud_backup": "tasks", "cloudsync": "syncs", "cloudsync.credentials": "credentials", "cronjob": "cron"}
space, verb = method.rsplit(".", 1)
rows = state[tables[space]]
if verb == "query":
    wanted = args[0] if args else []
    answer = [r for r in rows if all(r[k] == v for k, _, v in wanted)]
elif verb == "delete":
    state[tables[space]] = [r for r in rows if r["id"] != args[0]]
    state["deleted"].append(f"{space} {args[0]}")
elif verb == "create":
    answer = {**args[0], "id": 5}
    rows.append(answer)
elif method == "cronjob.run":
    os.rmdir(rows[-1]["command"].split(" ", 1)[1])
    # What someone else does while the command runs.
    state["syncs"] += state.pop("meanwhile", [])
else:
    sys.exit(f"unexpected midclt call: {method}")
json.dump(state, open(f"{root}/state.json", "w"))
print(json.dumps(answer))
`

const keyId = "004aaaaaaaaaaaa0000000016"

const task = (
  id: number,
  description: string,
  folder: string,
  cred = 9,
  source = `/mnt/tank/${folder}`,
) => ({
  id,
  description,
  path: source,
  enabled: false,
  keep_last: 4,
  pre_script: "",
  post_script: "",
  attributes: { bucket: "smith-simms-family-truenas", folder },
  credentials: { id: cred },
})

const s3 = (access_key_id: string) => ({ type: "S3", access_key_id })

const nas = (
  others: Record<string, unknown>[] = [],
  change: (state: any, fixture: string) => void = () => {},
) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-remove-"))
  tmpDirs.push(dir)
  fs.writeFileSync(path.join(dir, "midclt"), midclt, { mode: 0o755 })
  const fixture = path.join(dir, "fixture")
  fs.mkdirSync(fixture)
  for (const n of [0, 1, 2]) {
    fs.writeFileSync(
      path.join(fixture, `file-${n}.txt`),
      `failed attempt trial, file ${n}\n`,
    )
  }
  const state = path.join(dir, "state.json")
  const initial = {
    tasks: [
      task(
        1,
        "Counted backup trial - gaming-pc",
        "counted/gaming-pc-trial",
        9,
        "/mnt/tank/backups/windows/gaming-pc",
      ),
      task(
        2,
        "Counted backup trial - failed attempt",
        "counted/failed-attempt-trial",
        9,
        fixture,
      ),
    ],
    syncs: [task(3, "gaming-pc", "/gaming-pc", 4), ...others],
    credentials: [
      { id: 9, name: "Backblaze B2 counted backups", provider: s3(keyId) },
      { id: 4, name: "Backblaze B2" },
    ],
    cron: [],
    deleted: [],
  }
  change(initial, fixture)
  fs.writeFileSync(state, JSON.stringify(initial))
  // The fixture's path is the only thing the stand-in changes in the script.
  const moved = path.join(dir, "remove.py")
  fs.writeFileSync(
    moved,
    fs
      .readFileSync(script, "utf8")
      .replace("/mnt/tank/counted-backup-trial-fixture", fixture),
  )
  const run = (key = keyId) =>
    spawnSync("python3", [moved], {
      input: JSON.stringify({ keyId: key }),
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    })
  const read = () => JSON.parse(fs.readFileSync(state, "utf8"))
  return { run, read, fixture }
}

describe("removing the counted backup trial from the NAS", () => {
  it("removes its tasks, credential and folder, keeps the rest, and can run again", () => {
    const { run, read, fixture } = nas()
    const first = run()

    expect(first.stdout).toContain("The NAS holds nothing of the trial.")
    expect(first.status).toBe(0)
    expect(read().deleted).toEqual([
      "cloud_backup 1",
      "cloud_backup 2",
      "cloudsync.credentials 9",
      "cronjob 5",
    ])
    expect(fs.existsSync(fixture)).toBe(false)
    expect(run().status).toBe(0)
  })

  it("changes nothing when another task uses the credential", () => {
    const { run, read, fixture } = nas([task(7, "photos", "/photos", 9)])

    expect(run().status).toBe(1)
    expect(read().deleted).toEqual([])
    expect(fs.readdirSync(fixture)).toHaveLength(3)
  })

  it("changes nothing when the folder holds a file the trial did not write", () => {
    const { run, read, fixture } = nas()
    fs.writeFileSync(path.join(fixture, "file-1.txt"), "someone else's\n")

    expect(run().status).toBe(1)
    expect(read().deleted).toEqual([])
    expect(fs.readdirSync(fixture)).toHaveLength(3)
  })

  const cronJob = (fixture: string, over = {}) => ({
    id: 3,
    description: "Remove the counted backup trial folder",
    command: `rmdir ${fixture}`,
    user: "root",
    enabled: false,
    ...over,
  })

  it("finishes a run that stopped after it made its cron job", () => {
    for (const folderGone of [false, true]) {
      const { run, read } = nas([], (state, fixture) => {
        state.tasks = []
        state.credentials = state.credentials.slice(1)
        state.cron = [cronJob(fixture)]
        if (folderGone) fs.rmSync(fixture, { recursive: true })
      })

      expect(run("").status).toBe(0)
      expect(read().cron).toEqual([])
    }
  })

  it("fails when a cloud sync changes while it runs", () => {
    const { run } = nas([], (state) => {
      state.meanwhile = [task(8, "new", "/new", 4)]
    })

    const done = run()

    expect(done.status).toBe(1)
    expect(done.stdout).toContain("changed while this ran")
  })

  it("changes nothing for a task or credential that is not as the trial made it", () => {
    const foreign: ((state: any) => void)[] = [
      (s) => (s.tasks[0].enabled = true),
      (s) => (s.tasks[0].pre_script = "echo"),
      (s) => (s.tasks[0].post_script = "echo"),
      (s) => (s.tasks[1].keep_last = 30),
      (s) => (s.tasks[1].credentials = { id: 4 }),
      (s) => s.tasks.push({ ...s.tasks[0], id: 6 }),
      (s) => s.credentials.push({ ...s.credentials[0], id: 6 }),
      (s) => (s.credentials[0].provider.type = "STORJ_IX"),
    ]
    for (const make of foreign) {
      const { run, read } = nas([], make)

      expect(run().status).toBe(1)
      expect(read().deleted).toEqual([])
    }
  })

  // Bounded check: every combination of the ways a trial name can hold something else.
  it("changes nothing when anything under a trial name is not the trial's", () => {
    const foreign: ((state: any, fixture: string) => void)[] = [
      (s) => (s.tasks[0].attributes.folder = "gaming-pc"),
      (s) => (s.tasks[1].attributes.bucket = "another-bucket"),
      (s) => (s.tasks[1].job = { state: "RUNNING" }),
      (s) => s.syncs.push(task(7, "photos", "/photos", 9)),
      (_, f) => fs.writeFileSync(path.join(f, "file-1.txt"), "not ours\n"),
      (_, f) => fs.writeFileSync(path.join(f, "notes.txt"), "not ours\n"),
      (s) => (s.credentials[0].provider = s3("004another")),
      (s) => (s.tasks[0].path = "/mnt/tank/photos"),
      (s, f) => s.cron.push(cronJob(f, { command: "rm -r /mnt/tank" })),
    ]
    for (let set = 1; set < 2 ** foreign.length; set++) {
      const { run, read, fixture } = nas([], (state, folder) => {
        foreign.forEach((make, i) => set & (1 << i) && make(state, folder))
      })
      const files = fs.readdirSync(fixture)

      expect({ set, status: run().status }).toEqual({ set, status: 1 })
      expect(read().deleted).toEqual([])
      expect(fs.readdirSync(fixture)).toEqual(files)
    }
  }, 60000)
})
