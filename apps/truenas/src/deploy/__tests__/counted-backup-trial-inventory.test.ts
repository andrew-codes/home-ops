// Source: the choice to verify ownership first and remove only confirmed leftovers
// of the counted backup trial.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const script = path.join(
  __dirname,
  "..",
  "files",
  "counted-backup-trial-inventory.py",
)
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

const keyId = "004aaaaaaaaaaaa0000000016"
const settings = {
  keyId,
  key: "secret-key",
  password: "secret-restic",
  openRepository: true,
}
const pack = "ab".repeat(32)
const index = "cd".repeat(32)
const snapshot = "ef".repeat(32)

// Stand-ins that note each call and answer only reads.
const midclt = `#!/usr/bin/env python3
import json, os, sys
root = os.path.dirname(os.path.realpath(__file__))
method = sys.argv[2]
open(f"{root}/calls", "a").write(f"midclt {method}\\n")
state = json.load(open(f"{root}/state.json"))
if method == os.environ.get("BROKEN") or method not in state:
    print("secret-key secret-restic", file=sys.stderr)
    sys.exit(1)
print(json.dumps(state[method]))
`

const restic = `#!/usr/bin/env python3
import json, os, sys
root = os.path.dirname(os.path.realpath(__file__))
args = sys.argv[1:]
assert args[:3] == ["--no-lock", "--no-cache", "-r"], args
assert "secret" not in " ".join(args)
assert os.environ["RESTIC_PASSWORD"] == "secret-restic"
args = args[4:]
open(f"{root}/calls", "a").write(f"restic {' '.join(args[:2])}\\n")
if os.environ.get("BROKEN") == "restic":
    print("secret-key secret-restic", file=sys.stderr)
    sys.exit(1)
if args == ["cat", "config"]:
    print("{}")
elif args == ["list", "index"]:
    print("\\n".join(["${index}"] * int(os.environ.get("INDEXES", "1"))))
elif args[:2] == ["cat", "index"]:
    print(json.dumps({"packs": [{"id": "${pack}"}]}))
elif args == ["snapshots", "--json"]:
    print(json.dumps([{"id": "${snapshot}", "time": "2027-01-01T14:45:00Z", "paths": ["secret-path"], "hostname": "secret-host"}]))
else:
    sys.exit(2)
`

const nas = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-inventory-"))
  tmpDirs.push(dir)
  fs.writeFileSync(path.join(dir, "midclt"), midclt, { mode: 0o755 })
  fs.writeFileSync(path.join(dir, "restic"), restic, { mode: 0o755 })
  const fixture = path.join(dir, "fixture")
  fs.mkdirSync(fixture)
  fs.writeFileSync(
    path.join(fixture, "file-0.txt"),
    "failed attempt trial, file 0\n",
  )
  // Named as the trial's and linked elsewhere, and a file it never wrote: neither
  // may be opened.
  fs.writeFileSync(
    path.join(dir, "elsewhere"),
    "failed attempt trial, file 1\n",
  )
  fs.linkSync(path.join(dir, "elsewhere"), path.join(fixture, "file-1.txt"))
  fs.writeFileSync(path.join(fixture, "secret-notes.txt"), "someone else's\n")
  fs.chmodSync(path.join(fixture, "secret-notes.txt"), 0)
  const s3 = {
    type: "S3",
    access_key_id: keyId,
    secret_access_key: "secret-key",
    endpoint: "https://s3.us-west-004.backblazeb2.com",
  }
  fs.writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      "cloudsync.credentials.query": [
        // Listed first, and not the one to open the repository with.
        {
          id: 8,
          name: "Backblaze B2 counted backups",
          provider: { ...s3, access_key_id: "another", endpoint: "secret-url" },
        },
        { id: 9, name: "Backblaze B2 counted backups", provider: s3 },
        // The same key, saved a second time and used by a live sync.
        {
          id: 4,
          name: "secret-name",
          provider: { type: "B2", account: keyId },
        },
        { id: 5, name: "Other", provider: { type: "B2", account: "x" } },
      ],
      "cloud_backup.query": [
        {
          id: 1,
          description: "Counted backup trial - failed attempt",
          password: "secret-restic",
          args: "--x secret-arg",
          pre_script: "secret-script",
          attributes: { bucket: "secret-bucket" },
          credentials: { id: 9, provider: s3 },
        },
      ],
      "cloudsync.query": [
        {
          id: 3,
          description: "secret-sync",
          enabled: true,
          credentials: { id: 4, provider: s3 },
        },
      ],
      "cronjob.query": [{ id: 2, command: "curl secret-token", user: "root" }],
    }),
  )
  const moved = path.join(dir, "inventory.py")
  fs.writeFileSync(
    moved,
    fs
      .readFileSync(script, "utf8")
      .replace("/mnt/tank/counted-backup-trial-fixture", fixture),
  )
  const run = (broken = "", over = {}, env = {}, program = moved) =>
    spawnSync("python3", [program], {
      input: JSON.stringify({ ...settings, ...over }),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        BROKEN: broken,
        ...env,
      },
    })
  const calls = () =>
    fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n")
  // Swaps file-0 for the linked file just before the script opens it.
  const swapped = path.join(dir, "swapped.py")
  fs.writeFileSync(
    swapped,
    `import os, runpy
real = os.open
def swap(name, *args, **more):
    if name == "file-0.txt":
        os.link(${JSON.stringify(path.join(dir, "elsewhere"))}, ${JSON.stringify(path.join(fixture, "new"))})
        os.replace(${JSON.stringify(path.join(fixture, "new"))}, ${JSON.stringify(path.join(fixture, "file-0.txt"))})
    return real(name, *args, **more)
os.open = swap
runpy.run_path(${JSON.stringify(moved)}, run_name="__main__")
`,
  )
  return { run, calls, swapped }
}

describe("the inventory of the counted backup trial on the NAS", () => {
  it("reports the objects, who uses the key and what the repository holds", () => {
    const { run, calls } = nas()
    const done = run()

    expect(done.stderr).toBe("")
    expect(done.stdout).not.toContain("secret")
    const found = JSON.parse(done.stdout)
    expect(found.tasks).toEqual([
      expect.objectContaining({ id: 1, credential: 9 }),
    ])
    expect(found.tasks[0].asMade).toMatchObject({
      no_args: false,
      no_pre_script: false,
      no_post_script: true,
    })
    expect(found.credentials.map((c: any) => c.id)).toEqual([8, 9, 4])
    expect(found.usersOfThoseCredentials).toEqual([
      { kind: "backup", id: 1, trialTask: true },
      { kind: "sync", id: 3, trialTask: false },
    ])
    expect(found.cronJobs).toEqual([
      { id: 2, removesTheFixture: false, asRoot: true, enabled: false },
    ])
    // file-0, the linked file-1 and the foreign one.
    expect(found.fixture.files.map((f: any) => f.asWritten)).toEqual([
      true,
      null,
      null,
    ])
    expect(found.repository.files).toEqual([
      "config",
      `index/${index}`,
      `data/ab/${pack}`,
      `snapshots/${snapshot}`,
    ])
    expect(
      calls().filter((c) => c.startsWith("midclt") && !c.endsWith(".query")),
    ).toEqual([])
  })

  it("opens no repository unless told to, and reads none of it", () => {
    const { run, calls } = nas()
    const done = run("", { openRepository: false })

    expect(JSON.parse(done.stdout).repository).toEqual({ opened: false })
    expect(calls().filter((c) => c.startsWith("restic"))).toEqual([])
  })

  it("says only which command failed, by its status, and prints nothing", () => {
    for (const [broken, status] of [
      ["cloudsync.credentials.query", 10],
      ["cloud_backup.query", 11],
      ["cloudsync.query", 12],
      ["cronjob.query", 13],
      ["restic", 14],
    ] as const) {
      const done = nas().run(broken)

      expect(done.status).toBe(status)
      expect(done.stdout + done.stderr).toBe("")
    }
  })

  it("runs a bounded number of restic commands", () => {
    const { run, calls } = nas()
    const done = run("", {}, { INDEXES: "11" })

    expect(JSON.parse(done.stdout).repository).toEqual({ opened: false })
    expect(calls().filter((c) => c.startsWith("restic cat index"))).toEqual([])
  })

  it("does not read a file put in a fixture file's place", () => {
    const { run, swapped } = nas()
    const done = run("", {}, {}, swapped)

    expect(done.stderr).toBe("")
    expect(JSON.parse(done.stdout).fixture.files[0].asWritten).toBeNull()
  })
})
