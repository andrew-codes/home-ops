// Source: the ask to try TrueNAS's restic backup, keep_last 4, on the gaming-pc
// dataset: take 5 backups, confirm that 4 remain, that prune works and that a
// file restores, and stop and report if any of that fails.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const script = path.join(__dirname, "..", "files", "counted-backup-trial.py")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// A stand-in midclt: a NAS that keeps `keep` snapshots after each backup, and
// restores the file at its listed size plus `grow` bytes.
const midclt = `#!/usr/bin/env python3
import json, os, sys
root = os.path.dirname(os.path.realpath(__file__))
state_file = f"{root}/state.json"
state = json.load(open(state_file))
args = [a for a in sys.argv[2:] if a != "-j"]
secret = json.load(sys.stdin) if args[-1] == "-" else None
if secret is not None:
    args = args[:-1]
method, args = args[0], [json.loads(a) if a[:1] in '[{' or a.isdigit() else a for a in args[1:]]
open(f"{root}/calls", "a").write(" ".join(sys.argv[1:]) + "\\n")
files = [
    {"name": "big.vhdx", "path": "/pc/big.vhdx", "type": "file", "size": 500},
    {"name": "small.txt", "path": "/pc/small.txt", "type": "file", "size": 7},
]
answer = None
if method == "cloudsync.credentials.query":
    answer = state["credentials"]
elif method == "cloudsync.credentials.create":
    state["credentials"] = [{"id": 9, **secret}]
    answer = state["credentials"][0]
elif method == "cloud_backup.query":
    answer = state["tasks"]
elif method == "cloud_backup.create":
    state["tasks"] = [{**secret, "id": 3, "credentials": {"id": secret["credentials"]}, "exclude": []}]
    answer = state["tasks"][0]
elif method == "cloud_backup.update":
    state["tasks"][0].update(args[1])
elif method == "cloud_backup.list_snapshots":
    answer = [{"id": f"s{n}", "time": {"$date": n}} for n in state["snapshots"]]
elif method == "cloud_backup.sync":
    state["next"] += 1
    state["snapshots"] = (state["snapshots"] + [state["next"]])[-state["keep"]:]
    state["excluded"].append(state["tasks"][0]["exclude"])
elif method == "core.get_jobs":
    answer = [{"logs_excerpt": "files_new: 2\\nfiles_unmodified: 0"}]
elif method == "cloud_backup.list_snapshot_directory":
    folder = args[2]
    answer = [{"name": "pc", "path": "/pc", "type": "dir"}] if folder == "/" else [{"name": "pc", "path": "/pc", "type": "dir"}] + files
elif method == "filesystem.stat":
    if not os.path.exists(args[0]):
        sys.exit("[ENOENT] not found")
    answer = {"size": os.path.getsize(args[0])}
elif method == "filesystem.mkdir":
    os.mkdir(args[0]["path"])
elif method == "cloud_backup.restore":
    _, _, folder, target, options = args
    name = options["include"][0].lstrip("/")
    size = next(f["size"] for f in files if f["path"] == f"{folder}/{name}")
    open(f"{target}/{name}", "w").write("x" * (size + state["grow"]))
else:
    sys.exit(f"unexpected midclt call: {method}")
json.dump(state, open(state_file, "w"))
print(json.dumps(answer))
`

const nas = (over: Record<string, unknown> = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-trial-"))
  tmpDirs.push(dir)
  fs.writeFileSync(path.join(dir, "midclt"), midclt, { mode: 0o755 })
  const stateFile = path.join(dir, "state.json")
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      credentials: [],
      tasks: [],
      snapshots: [],
      excluded: [],
      next: 0,
      keep: 4,
      grow: 0,
      ...over,
    }),
  )
  const run = () => {
    const result = spawnSync("python3", [script], {
      encoding: "utf8",
      input: JSON.stringify({
        bucket: "a-bucket",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        region: "us-west-004",
        keyId: "key-id",
        key: "do-not-print-key",
        password: "do-not-print-password",
        restoreDir: path.join(dir, "restore"),
      }),
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    })
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      state: JSON.parse(fs.readFileSync(stateFile, "utf8")),
      calls: fs.readFileSync(path.join(dir, "calls"), "utf8"),
    }
  }
  return run
}

describe("the counted backup trial on the NAS", () => {
  it("passes when 4 of 5 backups stay and a file restores, and can run again", () => {
    const run = nas()
    const first = run()

    expect(first.output).toContain("Restore: 1 file restored")
    expect(first.status).toBe(0)
    expect(first.state.snapshots).toEqual([2, 3, 4, 5])
    // The first backup holds everything, so the later ones give prune data to delete.
    expect(first.state.excluded).toEqual([[], ...Array(4).fill(["big.vhdx"])])
    expect(first.state.tasks[0]).toMatchObject({
      path: "/mnt/tank/backups/windows/gaming-pc",
      attributes: { bucket: "a-bucket", folder: "counted/gaming-pc-trial" },
      keep_last: 4,
      enabled: false,
      exclude: [],
    })
    expect(first.calls + first.output).not.toContain("do-not-print")

    const again = run()
    expect(again.status).toBe(0)
    expect(again.state.snapshots).toEqual([7, 8, 9, 10])
  }, 30_000)

  it.each([
    ["5 stay", { keep: 5 }, "after backup 5, 5 snapshots stayed"],
    ["3 stay", { keep: 3 }, "after backup 4, 3 snapshots stayed"],
    ["the restore differs", { grow: 1 }, "restored file has 8 bytes, not 7"],
  ])(
    "fails when %s",
    (_name, over, reason) => {
      const result = nas(over)()

      expect(result.output).toContain("TRIAL FAILED")
      expect(result.output).toContain(reason)
      expect(result.status).toBe(1)
      expect(result.state.tasks[0].exclude).toEqual([])
    },
    30_000,
  )

  // Bounded check: every history of up to 6 earlier snapshots and every set of
  // them, with or without the new one, that a backup could leave.
  it("accepts a backup only when exactly the newest 4 stay, in every case", () => {
    const check = `
import importlib.util, itertools
spec = importlib.util.spec_from_file_location("trial", ${JSON.stringify(script)})
trial = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trial)
cases = 0
for earlier in range(7):
    before = list(range(earlier))
    every = before + [earlier]
    newest = [i for i in every if sum(j > i for j in every) < 4]
    for size in range(len(every) + 1):
        for after in itertools.combinations(every, size):
            cases += 1
            accepted = trial.kept_wrongly(before, list(after)) is None
            assert accepted == (list(after) == newest), (before, after)
print(cases)
`
    const result = spawnSync("python3", ["-B", "-c", check], {
      encoding: "utf8",
    })

    expect(result.stderr).toBe("")
    expect(result.stdout.trim()).toBe("254")
  })
})
