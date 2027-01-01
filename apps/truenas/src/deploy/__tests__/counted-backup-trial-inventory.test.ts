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
const settings = { keyId, key: "secret-key", password: "secret-restic" }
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
    print("${index}")
elif args[:2] == ["cat", "index"]:
    print(json.dumps({"packs": [{"id": "${pack}"}]}))
elif args == ["snapshots", "--json"]:
    print(json.dumps([{"id": "${snapshot}", "paths": ["/mnt/tank/fixture"]}]))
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
  fs.writeFileSync(path.join(fixture, "notes.txt"), "someone else's\n")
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
        { id: 9, name: "Backblaze B2 counted backups", provider: s3 },
        // The same key, saved a second time and used by a live sync.
        { id: 4, name: "Copy", provider: { type: "B2", account: keyId } },
        { id: 5, name: "Other", provider: { type: "B2", account: "x" } },
      ],
      "cloud_backup.query": [
        {
          id: 1,
          description: "Counted backup trial - failed attempt",
          password: "secret-restic",
          args: "--x",
          credentials: { id: 9, provider: s3 },
        },
      ],
      "cloudsync.query": [
        {
          id: 3,
          description: "gaming-pc",
          enabled: true,
          credentials: { id: 4, provider: s3 },
        },
      ],
      "cronjob.query": [],
    }),
  )
  const moved = path.join(dir, "inventory.py")
  fs.writeFileSync(
    moved,
    fs
      .readFileSync(script, "utf8")
      .replace("/mnt/tank/counted-backup-trial-fixture", fixture),
  )
  const run = (broken = "") =>
    spawnSync("python3", [moved], {
      input: JSON.stringify(settings),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        BROKEN: broken,
      },
    })
  const calls = () =>
    fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n")
  return { run, calls }
}

describe("the inventory of the counted backup trial on the NAS", () => {
  it("reports the objects, who uses the key and what the repository holds", () => {
    const { run, calls } = nas()
    const done = run()

    expect(done.stderr).toBe("")
    expect(done.stdout).not.toContain("secret")
    const found = JSON.parse(done.stdout)
    expect(found.tasks).toEqual([
      expect.objectContaining({ id: 1, args: "--x", credential: 9 }),
    ])
    expect(found.credentials.map((c: any) => c.id)).toEqual([9, 4])
    expect(found.usersOfThoseCredentials).toEqual([
      "Counted backup trial - failed attempt",
      "gaming-pc",
    ])
    expect(found.fixture.files.map((f: any) => f.asWritten)).toEqual([
      true,
      false,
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

  it("says only which command failed, and nothing it printed", () => {
    for (const broken of [
      "cloudsync.credentials.query",
      "cloud_backup.query",
      "cloudsync.query",
      "cronjob.query",
      "restic",
    ]) {
      const done = nas().run(broken)

      expect(done.status).toBe(1)
      expect(done.stdout).toBe("")
      expect(done.stderr).toContain("exited 1")
      expect(done.stderr).not.toContain("secret")
    }
  })
})
