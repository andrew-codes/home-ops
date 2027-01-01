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

// A stand-in NAS: midclt, restic and the web server that core.download points
// at. It keeps `keep` snapshots after each backup, counting a partial one as
// restic's unfiltered keep-last does, and restores the file at its listed size
// plus `grow` bytes, every byte `restoredByte`.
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
DATASET = "/mnt/tank/backups/windows/gaming-pc"
files = [
    {"name": "big.vhdx", "path": "/pc/big.vhdx", "type": "file", "size": 500, "mtime": 1000},
    {"name": "small.txt", "path": "/pc/small.txt", "type": "file", "size": 7, "mtime": 1000},
]
def task(number):
    return next(t for t in state["tasks"] if t["id"] == number)
answer = None
if method == "cloudsync.query":
    answer = state["syncs"]
elif method == "cloudsync.credentials.query":
    answer = state["credentials"]
elif method == "cloudsync.credentials.create":
    state["credentials"] = [{"id": 9, **secret}]
    answer = state["credentials"][0]
elif method == "cloud_backup.query":
    answer = state["tasks"]
elif method == "cloud_backup.create":
    answer = {**secret, "id": len(state["tasks"]) + 3, "credentials": {"id": secret["credentials"]}, "exclude": []}
    state["tasks"].append(answer)
elif method == "cloud_backup.update":
    task(args[0]).update(args[1])
elif method == "cloud_backup.list_snapshots":
    if str(args[0]) not in state["snapshots"]:
        sys.exit("Is there a repository at the following location?")
    answer = [{"id": f"s{n}", "time": {"$date": n}} for n in state["snapshots"][str(args[0])]]
elif method == "cloud_backup.sync":
    state["next"] += 1
    kept = state["snapshots"].get(str(args[0]), [])
    if state["partialForgotten"]:
        kept = [n for n in kept if n == int(n)]
    state["snapshots"][str(args[0])] = (kept + [state["next"]])[-state["keep"]:]
    if args[0] == 3:
        state["excluded"].append(task(3)["exclude"])
elif method == "core.get_jobs":
    answer = [{"logs_excerpt": "files_new: 2\\nfiles_unmodified: 0"}]
elif method == "cloud_backup.list_snapshot_directory":
    folder = args[2]
    answer = [{"name": "pc", "path": "/pc", "type": "dir"}] if folder == "/" else [{"name": "pc", "path": "/pc", "type": "dir"}] + files
elif method == "filesystem.stat":
    if args[0].startswith(DATASET):
        found = next(f for f in files if DATASET + f["path"] == args[0])
        answer = {"size": found["size"], "mtime": found["mtime"] + state["touched"] * (found["name"] == "small.txt")}
    else:
        answer = {"size": os.path.getsize(args[0])}
elif method == "filesystem.mkdir":
    os.mkdir(args[0]["path"])
elif method == "cloud_backup.restore":
    _, _, folder, target, options = args
    name = options["include"][0].lstrip("/")
    size = next(f["size"] for f in files if f["path"] == f"{folder}/{name}")
    open(f"{target}/{name}", "w").write(state["restoredByte"] * (size + state["grow"]))
elif method == "core.download":
    state["downloads"].append(args[1][0])
    answer = [7, f"/_download/{len(state['downloads']) - 1}?auth_token=t"]
elif method == "system.general.config":
    answer = {"ui_port": int(open(f"{root}/port").read())}
else:
    sys.exit(f"unexpected midclt call: {method}")
json.dump(state, open(state_file, "w"))
print(json.dumps(answer))
`

const restic = `#!/usr/bin/env python3
import json, os, sys
root = os.path.dirname(os.path.realpath(__file__))
state = json.load(open(f"{root}/state.json"))
open(f"{root}/calls", "a").write("restic " + " ".join(sys.argv[1:]) + "\\n")
if os.stat("file-0.txt").st_mode & 0o777:
    sys.exit(0)
night = str(next(t["id"] for t in state["tasks"] if not t["snapshot"]))
# A half number marks the partial snapshot, taken after the last one.
state["snapshots"][night].append(state["next"] + 0.5)
json.dump(state, open(f"{root}/state.json", "w"))
sys.exit(3)
`

// Runs the script beside the web server it downloads from.
const harness = `
import http.server, json, os, runpy, sys, threading
root, script = sys.argv[1], sys.argv[2]
class Download(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        number = int(self.path.split("/")[2].split("?")[0])
        path = json.load(open(f"{root}/state.json"))["downloads"][number]
        self.send_response(200)
        self.end_headers()
        if path.startswith("/mnt/tank/backups/"):
            self.wfile.write(b"x" * 7)
        else:
            self.wfile.write(open(path, "rb").read())
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Download)
threading.Thread(target=server.serve_forever, daemon=True).start()
open(f"{root}/port", "w").write(str(server.server_port))
runpy.run_path(script, run_name="__main__")
`

const sync = {
  description: "gaming-pc",
  path: "/mnt/tank/backups/windows/gaming-pc",
  attributes: { bucket: "a-bucket", folder: "/gaming-pc" },
}

const nas = (over: Record<string, unknown> = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-trial-"))
  tmpDirs.push(dir)
  fs.writeFileSync(path.join(dir, "midclt"), midclt, { mode: 0o755 })
  fs.writeFileSync(path.join(dir, "restic"), restic, { mode: 0o755 })
  const stateFile = path.join(dir, "state.json")
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      syncs: [sync],
      credentials: [],
      tasks: [],
      snapshots: {},
      excluded: [],
      downloads: [],
      next: 0,
      keep: 4,
      grow: 0,
      touched: 0,
      restoredByte: "x",
      partialForgotten: false,
      ...over,
    }),
  )
  const run = (settings: Record<string, unknown> = {}) => {
    const result = spawnSync("python3", ["-c", harness, dir, script], {
      encoding: "utf8",
      input: JSON.stringify({
        bucket: "a-bucket",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        region: "us-west-004",
        keyId: "key-id",
        key: "do-not-print-key",
        password: "do-not-print-password",
        restoreDir: path.join(dir, "restore"),
        nightSource: path.join(dir, "night"),
        ...settings,
      }),
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    })
    return {
      status: result.status,
      output: `${result.stdout}${result.stderr}`,
      state: JSON.parse(fs.readFileSync(stateFile, "utf8")),
      calls: fs.existsSync(path.join(dir, "calls"))
        ? fs.readFileSync(path.join(dir, "calls"), "utf8")
        : "",
    }
  }
  return run
}

const writes = /\.(create|update|sync|restore|mkdir)\b|^restic /m

describe("the counted backup trial on the NAS", () => {
  it("passes 5 backups and a restore, then fails the night whose partial backup takes a good one's place", () => {
    const run = nas()
    const first = run()

    expect(first.output).toContain("its SHA-256 matches")
    expect(first.output).toContain("Five backups: passed.")
    expect(first.output).toContain(
      "TRIAL FAILED: after a partial backup only 3 of the last 4 successful backups remain",
    )
    expect(first.status).toBe(2)
    expect(first.state.snapshots["3"]).toEqual([2, 3, 4, 5])
    // The first backup holds everything, so the later ones give prune data to delete.
    expect(first.state.excluded).toEqual([[], ...Array(4).fill(["big.vhdx"])])
    expect(first.state.tasks).toMatchObject([
      {
        path: "/mnt/tank/backups/windows/gaming-pc",
        attributes: { bucket: "a-bucket", folder: "counted/gaming-pc-trial" },
        keep_last: 4,
        enabled: false,
        exclude: [],
      },
      {
        attributes: { folder: "counted/failed-attempt-trial" },
        keep_last: 4,
        enabled: false,
        snapshot: false,
      },
    ])
    expect(first.calls + first.output).not.toContain("do-not-print")

    const again = run()
    expect(again.status).toBe(2)
    expect(again.output).toContain("Five backups: passed.")
  }, 60_000)

  it("passes when the last 4 good backups survive a partial one too", () => {
    const result = nas({ partialForgotten: true })()

    expect(result.output).toContain(
      "Failed night: the last 4 successful backups remain.",
    )
    expect(result.status).toBe(0)
  }, 30_000)

  it.each([
    ["5 stay", { keep: 5 }, "after backup 5, 5 snapshots stayed"],
    ["3 stay", { keep: 3 }, "after backup 4, 3 snapshots stayed"],
    ["the restore has another size", { grow: 1 }, "has 8 bytes, not 7"],
    [
      "the restore has other bytes of the same size",
      { restoredByte: "y" },
      "content differs",
    ],
    ["no file is still as it was", { touched: 60 }, "two unchanged files"],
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

  const credential = {
    id: 9,
    name: "Backblaze B2 counted backups",
    provider: {
      type: "S3",
      access_key_id: "another-key",
      secret_access_key: "********",
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      region: "us-west-004",
    },
  }

  it.each([
    [
      "the gaming-pc sync uses another bucket",
      {
        syncs: [
          { ...sync, attributes: { bucket: "other", folder: "/gaming-pc" } },
        ],
      },
      "no longer uploads to the bucket",
    ],
    [
      "a cloud sync writes under counted/",
      {
        syncs: [
          sync,
          {
            ...sync,
            path: "/mnt/tank/x",
            attributes: { bucket: "a-bucket", folder: "counted/x" },
          },
        ],
      },
      "writes into the trial's folder",
    ],
    [
      "a credential of the trial's name holds another key",
      { credentials: [credential] },
      "is not the trial's",
    ],
    [
      "another task writes under counted/",
      {
        tasks: [
          {
            id: 1,
            description: "someone's",
            attributes: { bucket: "a-bucket", folder: "counted/x" },
          },
        ],
      },
      "writes into the trial's folder",
    ],
    [
      "a task of the trial's name backs up something else",
      {
        tasks: [
          {
            id: 1,
            description: "Counted backup trial - gaming-pc",
            path: "/mnt/tank/other",
            credentials: { id: 5 },
            attributes: {},
            exclude: ["kept"],
          },
        ],
      },
      "exists and differs",
    ],
  ])(
    "changes nothing when %s",
    (_name, over, reason) => {
      const result = nas(over)()

      expect(result.output).toContain(reason)
      expect(result.status).toBe(1)
      expect(result.calls).not.toMatch(writes)
    },
    30_000,
  )

  it("only reads in the preflight, and names the sync's bucket", () => {
    const result = nas()({ mode: "preflight" })

    expect(JSON.parse(result.output)).toEqual({
      bucket: "a-bucket",
      folder: "/gaming-pc",
      provisioned: false,
    })
    expect(result.status).toBe(0)
    expect(result.calls).not.toMatch(writes)
  })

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
