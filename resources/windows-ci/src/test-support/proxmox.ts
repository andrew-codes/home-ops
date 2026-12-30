import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// One stand-in for pvesh, qm, nft, unshare, systemctl, xorriso and apt-get. It keeps the VM's status and
// snapshots as Proxmox would, answers each other `pvesh get` from the given answers,
// fails the commands it is told to and records every command that writes.
const standIn = `#!/usr/bin/env python3
import json, os, sys
tool = os.path.basename(sys.argv[0])
args = sys.argv[1:]
line = " ".join([tool] + args)
with open(os.environ["STANDIN_STATE"]) as f:
    state = json.load(f)
reads = (tool == "pvesh" and args[0] == "get") or args[:1] == ["status"] or args[:2] == ["guest", "exec"]
if not reads:
    with open(os.environ["STANDIN_LOG"], "a") as f:
        f.write(line + "\\n")
if any(line.startswith(prefix) for prefix in state["fail"]):
    sys.stderr.write("stand-in failure: " + line)
    sys.exit(1)
if tool == "pvesh" and args[0] == "get":
    if args[1].endswith("/snapshot"):
        print(json.dumps([{"name": n, "snaptime": state.get("snaptime", 0)} for n in state["snapshots"]] + [{"name": "current"}]))
    elif args[1] in state["answers"]:
        print(json.dumps(state["answers"][args[1]]))
    else:
        sys.stderr.write("no such path " + args[1])
        sys.exit(2)
elif tool == "qm":
    verb = args[0]
    if verb == "status":
        print("status: " + state["status"])
    elif verb == "snapshot" and not state.get("snapshotLost"):
        state["snapshots"].append(args[2])
    elif verb == "delsnapshot":
        state["snapshots"].remove(args[2])
    elif verb == "start":
        state["status"] = "running"
    elif verb in ("shutdown", "rollback"):
        state["status"] = "stopped"
    elif args[:2] == ["guest", "exec"]:
        # Proxmox refuses the call for a VM whose guest agent is off.
        if not state.get("agent", True):
            sys.stderr.write("No QEMU guest agent configured")
            sys.exit(255)
        print(json.dumps({"exitcode": 0, "out-data": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGuest windows-ci\\r\\n"}))
elif args[:1] == ["show"]:
    sys.stdout.write(state.get("shown", ""))
elif tool == "unshare":
    state["loaded"] = sys.stdin.read()
    sys.stdout.write(state.get("definition", state.get("table", "")))
elif args[:2] == ["list", "table"]:
    sys.stdout.write(state.get("table", ""))
elif tool == "xorriso":
    open(args[args.index("-o") + 1], "w").write("iso")
with open(os.environ["STANDIN_STATE"], "w") as f:
    json.dump(state, f)
`

type State = {
  status?: string
  snapshots?: string[]
  /** false for a VM whose guest agent setting is off. */
  agent?: boolean
  answers?: Record<string, unknown>
  /** Command lines starting with one of these exit 1. */
  fail?: string[]
  /** `qm snapshot` succeeds and saves nothing. */
  snapshotLost?: boolean
  /** When every snapshot was taken, in seconds since 1970. */
  snaptime?: number
  /** What `systemctl show` prints. */
  shown?: string
  /** What `nft list table` prints. */
  table?: string
  /** What the filter's definition prints in its own namespace; `table` unless given. */
  definition?: string
}

const directories: string[] = []

const cleanUp = () => {
  directories.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
}

const temporaryDirectory = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-ci-"))
  directories.push(dir)
  return dir
}

/** Runs a real playbook on this computer against the stand-in. */
const runOnStandIn = (
  playbook: string,
  state: State,
  vars: Record<string, unknown>,
  dir: string = temporaryDirectory(),
) => {
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin, { recursive: true })
  for (const name of [
    "pvesh",
    "qm",
    "nft",
    "unshare",
    "systemctl",
    "xorriso",
    "apt-get",
  ]) {
    fs.writeFileSync(path.join(bin, name), standIn, { mode: 0o755 })
  }
  const stateFile = path.join(dir, "state.json")
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      status: "stopped",
      snapshots: [],
      answers: {},
      fail: [],
      ...state,
    }),
  )
  const log = path.join(dir, "calls.log")
  fs.writeFileSync(log, "")
  const result = spawnSync(
    "ansible-playbook",
    [
      "-i",
      "localhost,",
      playbook,
      "-e",
      JSON.stringify({
        ansible_connection: "local",
        ansible_become: "false",
        ansible_python_interpreter: "auto_silent",
        ...vars,
      }),
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STANDIN_STATE: stateFile,
        STANDIN_LOG: log,
        ANSIBLE_HOME: path.join(dir, "ansible"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "ansible-tmp"),
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_LOCALHOST_WARNING: "False",
      },
    },
  )
  const after = JSON.parse(fs.readFileSync(stateFile, "utf8"))
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    writes: fs.readFileSync(log, "utf8").split("\n").filter(Boolean),
    snapshots: after.snapshots as string[],
    /** What `unshare` was given on stdin. */
    loaded: after.loaded as string | undefined,
  }
}

export { cleanUp, runOnStandIn, temporaryDirectory }
export type { State }
