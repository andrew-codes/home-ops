import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

// Intent: HOO-990, the k8s-main move must check every precondition before it stops the VM,
// refuse without a recent verified backup, and stop at any failed step. These run
// src/provision/move-node.yml against stand-in Proxmox tools that keep a small state of the
// cluster and log every call, so each test can read what the play did and where the VM ended.

const playbook = path.join(__dirname, "..", "move-node.yml")
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// One stand-in script answers every Proxmox command the play runs. It reads the cluster state
// from STANDIN_STATE, logs its arguments to STANDIN_LOG and applies the change a real command
// would make (a migration moves the VM, a start runs it, a backup adds one).
const standin = `#!/usr/bin/env python3
import hashlib, json, os, sys, time
name = os.path.basename(sys.argv[0])
args = sys.argv[1:]
state_path = os.environ["STANDIN_STATE"]
state = json.load(open(state_path))
with open(os.environ["STANDIN_LOG"], "a") as log:
    log.write(json.dumps([name] + args) + "\\n")

def save():
    json.dump(state, open(state_path, "w"))

def out(text):
    sys.stdout.write(text)
    sys.exit(0)

def fail(text, code=2):
    sys.stderr.write(text + "\\n")
    sys.exit(code)

if name == "pvecm":
    out("Quorate:          " + ("Yes" if state["quorate"] else "No") + "\\n")

if name == "qm":
    cmd = args[0]
    if cmd == "config":
        lines = ["name: k8s-main", "cpu: " + state["cpu"], "memory: 24576",
                 "scsi0: local-lvm:vm-120144-disk-0,size=320G"]
        for index, bridge in enumerate(state["vm_bridges"]):
            lines.append("net%d: virtio=AA:BB:CC:00:00:%02X,bridge=%s" % (index, index, bridge))
        out("\\n".join(lines) + "\\n")
    if cmd == "status":
        out("status: " + state["vm_status"] + "\\n")
    if cmd == "shutdown":
        if state["shutdown_rc"] != 0:
            fail("shutdown failed")
        state["vm_status"] = "stopped"
        save()
        sys.exit(0)
    if cmd == "set":
        state["cpu"] = args[args.index("--cpu") + 1]
        save()
        sys.exit(0)
    if cmd == "start":
        if state["start_rc"] != 0:
            fail("start failed")
        state["vm_status"] = "running"
        save()
        sys.exit(0)
    if cmd == "migrate":
        if "--online" in args:
            if state["online_migrate_rc"] != 0:
                fail("online migration aborted: the VM stays on the source node")
            state["vm_node"] = args[2]
            save()
            sys.exit(0)
        if state["migrate_rc"] != 0:
            fail("migration failed: target storage error")
        state["vm_node"] = args[2]
        state["vm_status"] = "stopped"
        save()
        sys.exit(0)

if name == "pvesh":
    verb, path = args[0], args[1]
    if verb == "get" and path == "/cluster/resources":
        items = [
            {"type": "node", "node": "pve-next", "status": "online"},
            {"type": "node", "node": "pve-node-2", "status": "online" if state["target_online"] else "offline"},
            {"type": "qemu", "vmid": 120144, "name": "k8s-main", "node": state["vm_node"], "status": state["vm_status"]},
        ]
        out(json.dumps(items))
    if verb == "get" and path == "/storage/local":
        out(json.dumps({"storage": "local", "type": "dir", "path": os.environ["STANDIN_STORAGE"], "content": "iso,vztmpl,backup,snippets"}))
    if verb == "get" and path == "/nodes/pve-node-2/storage/local-lvm/status":
        out(json.dumps({"avail": state["target_pool_avail"]}))
    if verb == "get" and path == "/nodes/pve-node-2/network":
        out(json.dumps([{"iface": bridge, "type": "bridge", "bridge_ports": state["target_bridge_ports"]} for bridge in state["target_bridges"]]))
    if verb == "get" and path == "/nodes/pve-node-2/qemu/120144/status/current":
        out(json.dumps({"status": state["vm_node"] == "pve-node-2" and state["vm_status"] or "stopped"}))
    if verb == "create" and path == "/nodes/pve-node-2/qemu/120144/status/start":
        if state["start_rc"] != 0:
            fail("start failed")
        state["vm_status"] = "running"
        save()
        sys.exit(0)

if name == "pvesm":
    if args[0] == "list" and args[1] == "local-lvm":
        out(json.dumps([{"volid": "local-lvm:" + volume, "vmid": 120144} for volume in state["pool_volumes"]]))
    if args[0] == "list" and args[1] == "pbs-nas":
        out(json.dumps(state["backups"]))
    if args[0] == "extractconfig":
        backup = [b for b in state["backups"] if b["volid"] == args[1]]
        if not backup or not backup[0]["readable"]:
            fail("cannot read the backup configuration")
        out("name: k8s-main\\nmemory: 24576\\n")
    fail("unknown pvesm")

if name == "lvs":
    out("%d %s\\n" % (state["disk_virtual_bytes"], state["disk_data_percent"]))

if name == "ssh":
    # ssh -o BatchMode=yes root@pve-node-2 mkdir -p <folder>
    if "mkdir" in args:
        sys.exit(0)
    # ssh -o BatchMode=yes root@pve-node-2 sha256sum <path>
    if args[-2] == "sha256sum" or args[-1].startswith("/"):
        if state["target_snippet"] is None:
            fail("No such file or directory", 1)
        out("%s  %s\\n" % (state["target_snippet"], args[-1]))
    fail("unexpected ssh")

if name == "scp":
    # scp -o BatchMode=yes <source> root@pve-node-2:<path>
    source = args[-2]
    state["target_snippet"] = hashlib.sha256(open(source, "rb").read()).hexdigest()
    save()
    sys.exit(0)

if name == "vzdump":
    state["backups"].append({"volid": "pbs-nas:backup/vm/120144/%d" % int(time.time()),
                             "ctime": int(time.time()), "readable": state["vzdump_readable"]})
    save()
    sys.exit(0)

sys.stderr.write("stand-in has no answer for %s %s\\n" % (name, " ".join(args)))
sys.exit(2)
`

const DAY = 1_000_000

type Cluster = {
  vm_node: string
  vm_status: string
  vm_bridges: string[]
  target_bridges: string[]
  target_bridge_ports: string
  pool_volumes: string[]
  target_online: boolean
  target_snippet: string | null
  target_pool_avail: number
  quorate: boolean
  backups: { volid: string; ctime: number; readable: boolean }[]
  vzdump_readable: boolean
  cpu: string
  shutdown_rc: number
  migrate_rc: number
  online_migrate_rc: number
  start_rc: number
  disk_virtual_bytes: number
  disk_data_percent: number
}

const GIB = 1024 ** 3

// Like the real cluster on the day of the move: k8s-main on pve-next with a fresh readable
// backup, the storage bridge on both nodes, and room for the used part of its disk.
const healthy = (now: number): Cluster => ({
  vm_node: "pve-next",
  vm_status: "running",
  vm_bridges: ["vmbr0", "vmbr1"],
  target_bridges: ["vmbr0", "vmbr1"],
  target_bridge_ports: "enp5s0.20",
  // The VM's disk and its cloud-init drive, both on the thin pool: the real VM's layout.
  pool_volumes: ["vm-120144-disk-0", "vm-120144-cloudinit"],
  target_online: true,
  target_snippet: null,
  target_pool_avail: 3000 * GIB,
  quorate: true,
  backups: [{ volid: "pbs-nas:backup/vm/120144/fresh", ctime: now - 600, readable: true }],
  vzdump_readable: true,
  cpu: "host",
  shutdown_rc: 0,
  migrate_rc: 0,
  online_migrate_rc: 0,
  start_rc: 0,
  disk_virtual_bytes: 320 * GIB,
  disk_data_percent: 10,
})

const SNIPPET = "name: k8s-main\nusers: []\n"

type Run = { status: number | null; output: string; calls: string[][]; state: Cluster }

const run = (
  mode: "plan" | "backup" | "restart" | "move",
  change: (state: Cluster) => void = () => undefined,
): Run => {
  const now = Math.floor(Date.now() / 1000)
  const state = healthy(now)
  change(state)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-move-node-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  for (const name of ["qm", "pvesh", "pvesm", "pvecm", "lvs", "vzdump", "ssh", "scp"]) {
    fs.writeFileSync(path.join(bin, name), standin, { mode: 0o755 })
  }
  const storage = path.join(dir, "vz")
  fs.mkdirSync(path.join(storage, "snippets"), { recursive: true })
  fs.writeFileSync(path.join(storage, "snippets", "k8s-main-user.yaml"), SNIPPET)
  // The play compares the source checksum with the target's, so the target holds the copy's hash.
  if (state.target_snippet === "same") {
    state.target_snippet = crypto.createHash("sha256").update(SNIPPET).digest("hex")
  }
  const statePath = path.join(dir, "state.json")
  fs.writeFileSync(statePath, JSON.stringify(state))
  const log = path.join(dir, "calls.log")
  fs.writeFileSync(log, "")
  const result = spawnSync(
    "ansible-playbook",
    ["-i", "localhost,", playbook, "-e", JSON.stringify({
      move_mode: mode,
      ansible_connection: "local",
      ansible_become: false,
      start_delay_seconds: 0,
      start_retries: 1,
    })],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_LOCALHOST_WARNING: "False",
        STANDIN_STATE: statePath,
        STANDIN_LOG: log,
        STANDIN_STORAGE: storage,
      },
    },
  )
  const calls = fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[])
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls,
    state: JSON.parse(fs.readFileSync(statePath, "utf8")) as Cluster,
  }
}

const changed = (calls: string[][]) =>
  calls.filter(([name, ...args]) =>
    (name === "qm" && ["shutdown", "migrate", "set", "start"].includes(args[0])) ||
    name === "vzdump" ||
    name === "scp" ||
    (name === "ssh" && args.includes("mkdir")) ||
    (name === "pvesh" && args[0] === "create"),
  )

describe("move-node plan", () => {
  it("changes nothing and prints the copy's time both ways", () => {
    const result = run("plan")
    expect(result.status).toBe(0)
    expect(changed(result.calls)).toEqual([])
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("running")
    // Intent: HOO-544 item 2, both routes' outage is printed before anything runs. 10% of 320 GiB
    // is 32 GiB used; at 100 MiB/s the used part takes 327 s (5 min) and the whole 320 GiB 3276 s (54 min).
    expect(result.output).toContain("32 GiB used")
    expect(result.output).toContain("Move (offline copy of the whole virtual disk, nothing lost): 54 min")
    expect(result.output).toContain("Backup and restore (restore writes the used part, drops every write since the newest backup): 5 min")
  })

  it("refuses when the target has no bridge the VM's network cards use, before anything stops", () => {
    const result = run("plan", (state) => {
      state.target_bridges = ["vmbr0"]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("does not have all of them")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when a bridge the VM uses has no single port on the target node", () => {
    const result = run("plan", (state) => {
      state.target_bridge_ports = "enp5s0.20 enp6s0"
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("does not have all of them, each on exactly one port")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when the VM has a disk on the pool besides its own and its cloud-init drive", () => {
    const result = run("plan", (state) => {
      state.pool_volumes = ["vm-120144-disk-0", "vm-120144-disk-1"]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("and no other disk there but its cloud-init drive")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when the target node is offline", () => {
    const result = run("plan", (state) => {
      state.target_online = false
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("is not online in the cluster")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses without a quorate cluster", () => {
    const result = run("plan", (state) => {
      state.quorate = false
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("not quorate")
  })

  it("refuses when the target pool has no room for the used part and the reserve", () => {
    const result = run("plan", (state) => {
      state.target_pool_avail = 40 * GIB
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("needs 32 GiB and the reserve is 50 GiB")
  })
})

describe("move-node backup", () => {
  it("takes a protected backup and reads its configuration back", () => {
    const result = run("backup", (state) => {
      state.backups = []
    })
    expect(result.status).toBe(0)
    expect(result.calls.filter(([name]) => name === "vzdump")).toHaveLength(1)
    expect(result.state.backups).toHaveLength(1)
    expect(changed(result.calls).filter(([name]) => name !== "vzdump")).toEqual([])
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("running")
  })

  it("fails when the new backup cannot be read back", () => {
    const result = run("backup", (state) => {
      state.backups = []
      state.vzdump_readable = false
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("not readable as k8s-main")
  })
})

describe("move-node move", () => {
  it("refuses without any backup, before the VM stops", () => {
    const result = run("move", (state) => {
      state.backups = []
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No recent backup of k8s-main")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when the newest backup is older than two hours", () => {
    const result = run("move", (state) => {
      state.backups = [{ volid: "pbs-nas:backup/vm/120144/old", ctime: Math.floor(Date.now() / 1000) - 3 * 3600, readable: true }]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No recent backup of k8s-main")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when the recent backup cannot be read", () => {
    const result = run("move", (state) => {
      state.backups = [{ volid: "pbs-nas:backup/vm/120144/unreadable", ctime: Math.floor(Date.now() / 1000) - 600, readable: false }]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("not readable as k8s-main")
    expect(changed(result.calls)).toEqual([])
  })

  it("copies the snippet while the VM still runs, then stops, moves and starts it on pve-node-2", () => {
    const result = run("move")
    expect(result.status).toBe(0)
    const order = changed(result.calls).map(([name, ...args]) => `${name} ${args.join(" ")}`.trim())
    expect(order).toEqual([
      expect.stringMatching(/^ssh .* mkdir -p /),
      expect.stringMatching(/^scp /),
      "qm shutdown 120144 --timeout 900",
      "qm migrate 120144 pve-node-2 --with-local-disks --targetstorage local-lvm",
      "pvesh create /nodes/pve-node-2/qemu/120144/status/start",
    ])
    expect(result.state.vm_node).toBe("pve-node-2")
    expect(result.state.vm_status).toBe("running")
  })

  it("does not copy the snippet again when the target already holds it", () => {
    const result = run("move", (state) => {
      state.target_snippet = "same"
    })
    expect(result.status).toBe(0)
    expect(changed(result.calls).some(([name]) => name === "scp")).toBe(false)
  })

  it("stops after a failed migration: the VM stays stopped on pve-next and is not started", () => {
    const result = run("move", (state) => {
      state.migrate_rc = 1
    })
    expect(result.status).not.toBe(0)
    expect(result.calls.some(([name, ...args]) => name === "pvesh" && args[0] === "create")).toBe(false)
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("stopped")
  })
})

// Intent: HOO-544 route A, the captain's choice: one planned restart gives k8s-main a CPU type
// both nodes have, then the move runs online, and the offline copy stays as the fallback.
describe("move-node route A", () => {
  const SHARED_CPU = "x86-64-v3"

  it("plan says the move is online once the CPU type is shared", () => {
    const result = run("plan", (state) => {
      state.cpu = SHARED_CPU
    })
    expect(result.status).toBe(0)
    expect(changed(result.calls)).toEqual([])
    expect(result.output).toContain("Route: online, the VM keeps running")
  })

  it("moves the running VM online when the CPU type is shared, with no stop and no start", () => {
    const result = run("move", (state) => {
      state.cpu = SHARED_CPU
    })
    expect(result.status).toBe(0)
    const order = changed(result.calls).map(([name, ...args]) => `${name} ${args.join(" ")}`.trim())
    expect(order).toEqual([
      expect.stringMatching(/^ssh .* mkdir -p /),
      expect.stringMatching(/^scp /),
      "qm migrate 120144 pve-node-2 --online --with-local-disks --targetstorage local-lvm",
    ])
    expect(result.state.vm_node).toBe("pve-node-2")
    expect(result.state.vm_status).toBe("running")
  })

  it("falls back to the offline copy when the online move aborts, and leaves the VM running on pve-node-2", () => {
    const result = run("move", (state) => {
      state.cpu = SHARED_CPU
      state.online_migrate_rc = 1
    })
    expect(result.status).toBe(0)
    const order = changed(result.calls).map(([name, ...args]) => `${name} ${args.join(" ")}`.trim())
    expect(order).toEqual([
      expect.stringMatching(/^ssh .* mkdir -p /),
      expect.stringMatching(/^scp /),
      "qm migrate 120144 pve-node-2 --online --with-local-disks --targetstorage local-lvm",
      "qm shutdown 120144 --timeout 900",
      "qm migrate 120144 pve-node-2 --with-local-disks --targetstorage local-lvm",
      "pvesh create /nodes/pve-node-2/qemu/120144/status/start",
    ])
    expect(result.state.vm_node).toBe("pve-node-2")
    expect(result.state.vm_status).toBe("running")
  })

  it("restarts k8s-main once with the shared CPU type and leaves it running on pve-next", () => {
    const result = run("restart")
    expect(result.status).toBe(0)
    const order = changed(result.calls).map(([name, ...args]) => `${name} ${args.join(" ")}`.trim())
    expect(order).toEqual([
      "qm set 120144 --cpu x86-64-v3",
      "qm shutdown 120144 --timeout 900",
      "qm start 120144",
    ])
    expect(result.state.cpu).toBe(SHARED_CPU)
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("running")
  })

  it("restart fails when the VM does not start after the CPU change, and leaves it stopped", () => {
    const result = run("restart", (state) => {
      state.start_rc = 1
    })
    expect(result.status).not.toBe(0)
    expect(result.state.cpu).toBe(SHARED_CPU)
    expect(result.state.vm_status).toBe("stopped")
  })
})
