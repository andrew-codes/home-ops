import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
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

// The target's name in Proxmox, which is not the title of its 1Password item.
const TARGET = "node-b"
const TARGET_ADDRESS = "192.0.2.42"
const MIGRATION_ADDRESS = "192.0.2.52"
// The host key 1Password has for it.
const SAVED_KEY = "ssh-ed25519 AAAAsaved"
// The node the VM leaves, as the fields of the second node's item would hold it by mistake.
const SOURCE_FIELDS = {
  to_node: "pve-next",
  to_address: "192.0.2.41",
  to_host_key: "ssh-ed25519 AAAAsource",
}

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

// One stand-in script answers every Proxmox command the play runs. It reads the cluster state
// from STANDIN_STATE, logs its arguments to STANDIN_LOG and applies the change a real command
// would make (a migration moves the VM, a start runs it, a backup adds one).
const standin = `#!/usr/bin/env python3
import json, os, subprocess, sys, time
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

# A view of the files of its own for the command it starts, in which mount can put a file in another's place.
if name == "unshare":
    if args[:3] != ["--mount", "--propagation", "slave"]:
        fail("the view would not be its own")
    status = subprocess.call(args[3:])
    state = json.load(open(state_path))
    state["ssh_in_view"] = ""
    save()
    sys.exit(status)
if name == "mount":
    if state["mount_rc"] != 0:
        fail("mount: permission denied")
    state["ssh_in_view"] = open(args[1]).read()
    save()
    sys.exit(0)

# Each node with its address and the host key saved for it.
nodes = {"${TARGET}": ("${TARGET_ADDRESS}", "${SAVED_KEY}"),
         "pve-next": ("${SOURCE_FIELDS.to_address}", "${SOURCE_FIELDS.to_host_key}")}
# The node that runs the command: another one when ssh takes it there, under the host key saved for that node.
node = "pve-next"
if name == "ssh":
    hop = lambda address, key: ["-F", "/dev/null", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                                "-o", "UpdateHostKeys=no", "-o", "VerifyHostKeyDNS=no", "-o", "ControlPath=none",
                                "-o", "UserKnownHostsFile=none", "-o", "GlobalKnownHostsFile=none",
                                "-o", "KnownHostsCommand=/bin/echo %H " + key, "root@" + address]
    end = len(hop("", ""))
    reached = [one for one, (address, saved) in nodes.items() if args[:end] == hop(address, saved)]
    # As qm migrate signs in, at either address of the target, each with the host key it shows there.
    migration = ["-e", "none", "-o", "BatchMode=yes", "-o", "HostKeyAlias=${TARGET}"]
    if args[:len(migration)] == migration:
        end = len(migration) + 1
        shown = {"root@${TARGET_ADDRESS}": "${SAVED_KEY}", "root@${MIGRATION_ADDRESS}": state["migration_key"]}
        reached = ["${TARGET}"] if "/bin/echo %H " + shown[args[end - 1]] in state["ssh_in_view"] else []
    if not reached:
        fail("Host key verification failed.", 255)
    node, name, args = reached[0], args[end], args[end + 1:]
    if name == "/bin/true":
        sys.exit(0)
    if name == "pvesh" and args[0] != "--noproxy":
        fail("pvesh could ask another node over the cluster's own ssh")
on_target = node == "${TARGET}"

if name == "pvecm" and args == ["mtunnel", "-get_migration_ip"]:
    out(state["migration_answer"] + "\\n")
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
        if "/bin/echo %H ${SAVED_KEY}" not in state["ssh_in_view"]:
            fail("the ssh settings of this node choose the key")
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
    verb, path = [word for word in args if word != "--noproxy"][:2]
    if path.startswith("/nodes/") and path.split("/")[2] != node:
        fail("pvesh would ask that node over the cluster's own ssh")
    # /nodes/<node>/status, and not the storage status under the same node
    if verb == "get" and path.split("/")[1:2] == ["nodes"] and len(path.split("/")) == 4 and path.endswith("/status"):
        out(json.dumps({"cpuinfo": {"flags": state["flags"][path.split("/")[2]]}}))
    if verb == "get" and path == "/cluster/resources":
        items = [
            {"type": "node", "node": "pve-next", "status": "online"},
            {"type": "node", "node": "${TARGET}", "status": "online" if state["target_online"] else "offline"},
            {"type": "qemu", "vmid": 120144, "name": "k8s-main", "node": state["vm_node"], "status": state["vm_status"],
             **state["vm_more"]},
        ]
        out(json.dumps(items))
    if verb == "get" and path == "/cluster/status":
        out(json.dumps([{"type": "cluster", "id": "cluster", "name": "home", "nodes": 2, "quorate": 1},
                        {"type": "node", "id": "node/pve-next", "name": "pve-next", "local": 1, "online": 1, "ip": "192.0.2.41"},
                        {"type": "node", "id": "node/${TARGET}", "name": "${TARGET}", "local": 0,
                         "online": int(state["target_online"]), "ip": "${TARGET_ADDRESS}"}]))
    if verb == "get" and path == "/storage/local":
        out(json.dumps({"storage": "local", "type": "dir", "path": os.environ["STANDIN_STORAGE"], "content": "iso,vztmpl,backup,snippets"}))
    if verb == "get" and path == "/storage/local-lvm":
        out(json.dumps({"storage": "local-lvm", "type": "lvmthin", "vgname": "pve", "thinpool": "data"}))
    if verb == "get" and path == "/nodes/${TARGET}/network":
        out(json.dumps([{"iface": bridge, "type": "bridge", "bridge_ports": state["target_bridge_ports"]} for bridge in state["target_bridges"]]))
    if verb == "get" and path == "/nodes/${TARGET}/qemu/120144/status/current":
        out(json.dumps({"status": state["vm_node"] == "${TARGET}" and state["vm_status"] or "stopped"}))
    if verb == "create" and path == "/nodes/${TARGET}/qemu/120144/status/start":
        if state["start_rc"] != 0:
            fail("start failed")
        state["vm_status"] = "running"
        save()
        sys.exit(0)

if name == "pvesm":
    if args[0] == "list" and args[1] == "pbs-nas":
        out(json.dumps(state["backups"]))
    if args[0] == "extractconfig":
        backup = [b for b in state["backups"] if b["volid"] == args[1]]
        if not backup or not backup[0]["readable"]:
            fail("cannot read the backup configuration")
        out("name: k8s-main\\nmemory: 24576\\n")
    fail("unknown pvesm")

# lvs --noheadings ... pve/data, a 4000 GiB pool
if on_target and name == "lvs":
    size = 4000 * 1024 ** 3
    out("  %d %.2f\\n" % (size, 100 * (1 - state["target_pool_avail"] / size)))
# cat /sys/class/net/<bridge>/lower_<port>/carrier
if on_target and name == "cat":
    # A port has its own carrier file whether or not it is on a bridge; the bridge holds lower_<port> only for
    # a port on it now.
    entry = args[0].split("/")[-2]
    off = entry.startswith("lower_") and entry[len("lower_"):] not in state["target_live_ports"]
    if off or state["target_carrier"] is None:
        fail("cat: No such device", 1)
    out("%s\\n" % state["target_carrier"])
if on_target and name == "sha256sum":
    if state["target_snippet"] is None:
        fail("No such file or directory", 1)
    out("%s  %s\\n" % (state["target_snippet"], args[0]))

if name == "lvs":
    # The source's volumes, among them other guests' and a snapshot of this VM's disk.
    if "lv_name" in args:
        out("".join("  %s\\n" % volume for volume in
                    ["data", "vm-30000-disk-0", "snap_vm-120144-disk-0_before", *state["pool_volumes"]]))
    out("%d %s\\n" % (state["disk_virtual_bytes"], state["disk_data_percent"]))

if name == "vzdump":
    state["backups"].append({"volid": "pbs-nas:backup/vm/120144/%d" % int(time.time()),
                             "ctime": int(time.time()), "readable": state["vzdump_readable"]})
    save()
    sys.exit(0)

sys.stderr.write("stand-in has no answer for %s %s\\n" % (name, " ".join(args)))
sys.exit(2)
`

type Cluster = {
  vm_node: string
  vm_status: string
  vm_bridges: string[]
  target_bridges: string[]
  target_bridge_ports: string
  // The ports on the target's running bridges. The bridge list can also name one that is only staged.
  target_live_ports: string[]
  // Their link as the carrier file reads it: "1" up, null when unreadable.
  target_carrier: string | null
  pool_volumes: string[]
  target_online: boolean
  // What else the cluster says of the VM.
  vm_more: Record<string, string>
  mount_rc: number
  // What the target says of its address on the cluster's migration network, and the host key shown there.
  migration_answer: string
  migration_key: string
  // The program in the place of /usr/bin/ssh for what runs in a view of its own.
  ssh_in_view: string
  // The snippet on the target: null when missing, "same" for the copy of pve-next's, else another hash.
  target_snippet: string | null
  target_pool_avail: number
  quorate: boolean
  backups: { volid: string; ctime: number; readable: boolean }[]
  vzdump_readable: boolean
  cpu: string
  flags: Record<string, string>
  shutdown_rc: number
  migrate_rc: number
  online_migrate_rc: number
  start_rc: number
  disk_virtual_bytes: number
  disk_data_percent: number
}

const GIB = 1024 ** 3

// The CPU flags both nodes report in /proc/cpuinfo: x86-64-v3's set, and the same set without avx2.
const SHARED_FLAGS =
  "fpu sse sse2 ssse3 sse4_1 sse4_2 popcnt cx16 movbe aes xsave avx f16c fma abm avx2 bmi1 bmi2 rdrand rdseed"
const NO_AVX2 = SHARED_FLAGS.replace(" avx2", "")

// Like the real cluster on the day of the move: k8s-main on pve-next with a fresh readable
// backup, the storage bridge on both nodes, and room for the used part of its disk.
const healthy = (now: number): Cluster => ({
  vm_node: "pve-next",
  vm_status: "running",
  vm_bridges: ["vmbr0", "vmbr1"],
  target_bridges: ["vmbr0", "vmbr1"],
  target_bridge_ports: "enp5s0.20",
  target_live_ports: ["enp5s0.20"],
  target_carrier: "1",
  // The VM's disk and its cloud-init drive, both on the thin pool: the real VM's layout.
  pool_volumes: ["vm-120144-disk-0", "vm-120144-cloudinit"],
  target_online: true,
  vm_more: {},
  mount_rc: 0,
  migration_answer: "no ip",
  migration_key: SAVED_KEY,
  ssh_in_view: "",
  target_snippet: "same",
  target_pool_avail: 3000 * GIB,
  quorate: true,
  backups: [
    {
      volid: "pbs-nas:backup/vm/120144/fresh",
      ctime: now - 600,
      readable: true,
    },
  ],
  vzdump_readable: true,
  // The VM after its restart: the shared CPU type. Tests that need the host type set it.
  cpu: "x86-64-v3",
  flags: { "pve-next": SHARED_FLAGS, [TARGET]: SHARED_FLAGS },
  shutdown_rc: 0,
  migrate_rc: 0,
  online_migrate_rc: 0,
  start_rc: 0,
  disk_virtual_bytes: 320 * GIB,
  disk_data_percent: 10,
})

const SNIPPET = "name: k8s-main\nusers: []\n"

type Run = {
  status: number | null
  output: string
  calls: string[][]
  state: Cluster
}

const run = (
  mode: "plan" | "backup" | "restart" | "move" | "offline",
  change: (state: Cluster) => void = () => undefined,
  variables: Record<string, unknown> = {},
): Run => {
  const now = Math.floor(Date.now() / 1000)
  const state = healthy(now)
  change(state)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k8s-move-node-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  for (const name of [
    "qm",
    "pvesh",
    "pvesm",
    "pvecm",
    "lvs",
    "vzdump",
    "ssh",
    "unshare",
    "mount",
  ]) {
    fs.writeFileSync(path.join(bin, name), standin, { mode: 0o755 })
  }
  const storage = path.join(dir, "vz")
  fs.mkdirSync(path.join(storage, "snippets"), { recursive: true })
  fs.writeFileSync(
    path.join(storage, "snippets", "k8s-main-user.yaml"),
    SNIPPET,
  )
  // The play compares the source checksum with the target's, so the target holds the copy's hash.
  if (state.target_snippet === "same") {
    state.target_snippet = crypto
      .createHash("sha256")
      .update(SNIPPET)
      .digest("hex")
  }
  const statePath = path.join(dir, "state.json")
  fs.writeFileSync(statePath, JSON.stringify(state))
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
        move_mode: mode,
        to_node: TARGET,
        to_address: TARGET_ADDRESS,
        to_host_key: SAVED_KEY,
        ansible_connection: "local",
        ansible_become: false,
        start_delay_seconds: 0,
        start_retries: 1,
        ...variables,
      }),
    ],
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
  if (process.env.MOVE_DEBUG)
    console.log(
      `DEBUG status=${result.status}\n${result.stdout}${result.stderr}`,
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

/** What a node ran: a command that ssh takes to the target counts as the command itself. */
const asRun = (calls: string[][]) =>
  calls.map((call) =>
    call[0] === "ssh"
      ? call.slice(call.findIndex((word) => word.startsWith("root@")) + 1)
      : call,
  )

const changed = (calls: string[][]) =>
  asRun(calls).filter(
    ([name, ...args]) =>
      (name === "qm" &&
        ["shutdown", "migrate", "set", "start"].includes(args[0])) ||
      name === "vzdump" ||
      (name === "pvesh" && args.includes("create")) ||
      // Debian's lvs writes on the node without all of these: hint and lock files, and a devices
      // file it finds out of date.
      ([name, ...args].includes("lvs") &&
        !["--nolocking", "devices/hints=none", "--devicesfile="].every((word) =>
          args.includes(word),
        )),
  )

needsAnsible(describe)("move-node plan", () => {
  it("changes nothing and prints the copy's time both ways", () => {
    const result = run("plan")
    expect(result.status).toBe(0)
    expect(changed(result.calls)).toEqual([])
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("running")
    // Intent: HOO-544 item 2, both routes' outage is printed before anything runs. 10% of 320 GiB
    // is 32 GiB used; at 107 MiB/s (900 Mbit/s, measured on the management path) the used part takes 306 s (5 min) and the whole 320 GiB 3062 s (51 min).
    expect(result.output).toContain("32 GiB used")
    expect(result.output).toContain(
      "Offline copy (move_mode offline, the VM stopped; copies the whole virtual disk, nothing lost): 51 min",
    )
    expect(result.output).toContain(
      "Backup and restore (restore writes the used part, drops every write since the newest backup): 5 min",
    )
  })

  // HOO-1363: a sign-in uses the key that was compared. Proxmox HA would make the migration's sign-ins
  // itself, where the play cannot hold them to that key.
  it.each(["plan", "move", "offline"] as const)(
    "refuses in %s mode when Proxmox HA manages the VM, before anything changes",
    (mode) => {
      const result = run(mode, (state) => {
        state.vm_more = { hastate: "started" }
      })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("Proxmox HA manages k8s-main")
      expect(changed(result.calls)).toEqual([])
    },
  )

  it.each(["move", "offline"] as const)(
    "changes nothing in %s mode when qm migrate cannot be held to the saved key",
    (mode) => {
      const result = run(mode, (state) => {
        state.mount_rc = 32
      })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("mount: permission denied")
      expect(changed(result.calls)).toEqual([])
      expect(result.state.vm_node).toBe("pve-next")
      expect(result.state.vm_status).toBe("running")
    },
  )

  // HOO-1363: every key is checked before a machine changes. qm migrate would sign in to a second address of the target
  // only once the offline mode has stopped the VM.
  it.each([
    [
      "another machine answers there",
      `ip: '${MIGRATION_ADDRESS}'`,
      "ssh-ed25519 AAAAother",
    ],
    ["the target cannot say where it is", "no quorum", SAVED_KEY],
  ])("leaves the VM running in offline mode when %s", (_what, answer, key) => {
    const result = run("offline", (state) => {
      state.migration_answer = answer
      state.migration_key = key
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("k8s-main was not stopped")
    expect(changed(result.calls)).toEqual([])
    expect(result.state.vm_status).toBe("running")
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
    expect(result.output).toContain(
      "does not have all of them, each on exactly one port",
    )
    expect(changed(result.calls)).toEqual([])
  })

  // The bridge check counts ports; this one reads the link, so a port with no cable is refused too.
  it.each(["plan", "move", "offline"] as const)(
    "refuses in %s mode when the target's port has no link, before anything stops",
    (mode) => {
      const result = run(mode, (state) => {
        state.target_carrier = "0"
      })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain(`has no link on ${TARGET}`)
      expect(changed(result.calls)).toEqual([])
    },
  )

  it("refuses when the target's port link cannot be read", () => {
    const result = run("move", (state) => {
      state.target_carrier = null
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain(`has no link on ${TARGET}`)
    expect(changed(result.calls)).toEqual([])
  })

  it.each(["plan", "move", "offline"] as const)(
    "refuses in %s mode when the bridge's port is only staged, though it has link",
    (mode) => {
      const result = run(mode, (state) => {
        state.target_bridge_ports = "enp9s0"
      })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("is not on its bridge now")
      expect(changed(result.calls)).toEqual([])
    },
  )

  // Intent: the user's answer to the review of HOO-1145, "Skip the backup list and keep the
  // other checks": the move's own backup checks stay.
  it("reads the backups in a move even when told to leave them out", () => {
    const result = run(
      "move",
      (state) => {
        state.backups = []
      },
      { read_backups: false },
    )
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No recent backup")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when the VM has a disk on the pool besides its own and its cloud-init drive", () => {
    const result = run("plan", (state) => {
      state.pool_volumes = ["vm-120144-disk-0", "vm-120144-disk-1"]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "and no other disk there but its cloud-init drive",
    )
    expect(changed(result.calls)).toEqual([])
  })

  // The title of the node's 1Password item is not its name, and the play has no name of its own to
  // fall back to.
  it.each([
    [
      "the title of its item",
      { to_node: "pve-node-2" },
      "is not online in the cluster",
    ],
    [
      "no name",
      { to_node: undefined },
      "must be the target node's name in Proxmox",
    ],
    ["the node the VM leaves", SOURCE_FIELDS, "is already on pve-next"],
  ])(
    "refuses to move when it is given %s for the target",
    (_what, target, said) => {
      const result = run("move", () => undefined, target)
      expect(result.status).not.toBe(0)
      expect(result.output).toContain(said)
      expect(changed(result.calls)).toEqual([])
    },
  )

  // Every member of the cluster has a host key that the cluster knows, so only the address tells the
  // second node from another member.
  it.each([
    ["another address than the cluster has for it", "192.0.2.43"],
    ["no address", undefined],
  ])("refuses to move when it is given %s", (_what, address) => {
    const result = run("move", () => undefined, { to_address: address })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain(`another address for ${TARGET}`)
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

needsAnsible(describe)("move-node backup", () => {
  it("takes a protected backup and reads its configuration back", () => {
    const result = run("backup", (state) => {
      state.backups = []
    })
    expect(result.status).toBe(0)
    expect(result.calls.filter(([name]) => name === "vzdump")).toHaveLength(1)
    expect(result.state.backups).toHaveLength(1)
    expect(changed(result.calls).filter(([name]) => name !== "vzdump")).toEqual(
      [],
    )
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

needsAnsible(describe)("move-node move", () => {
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
      state.backups = [
        {
          volid: "pbs-nas:backup/vm/120144/old",
          ctime: Math.floor(Date.now() / 1000) - 3 * 3600,
          readable: true,
        },
      ]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("No recent backup of k8s-main")
    expect(changed(result.calls)).toEqual([])
  })

  it("refuses when the recent backup cannot be read", () => {
    const result = run("move", (state) => {
      state.backups = [
        {
          volid: "pbs-nas:backup/vm/120144/unreadable",
          ctime: Math.floor(Date.now() / 1000) - 600,
          readable: false,
        },
      ]
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("not readable as k8s-main")
    expect(changed(result.calls)).toEqual([])
  })

  it.each([
    ["its usual address", "no ip", TARGET_ADDRESS],
    [
      "an address on a migration network",
      `ip: '${MIGRATION_ADDRESS}'`,
      MIGRATION_ADDRESS,
    ],
  ])(
    "offline mode stops the VM, moves it to %s and starts it there",
    (_what, answer, address) => {
      const result = run("offline", (state) => {
        state.migration_answer = answer
      })
      expect(result.status).toBe(0)
      // Where the migration goes, before the VM stops.
      const at = (words: string) =>
        result.calls.findIndex((call) => call.join(" ").endsWith(words))
      expect(at(`root@${address} /bin/true`)).toBeGreaterThan(-1)
      expect(at(`root@${address} /bin/true`)).toBeLessThan(
        at("qm shutdown 120144 --timeout 900"),
      )
      const order = changed(result.calls).map(([name, ...args]) =>
        `${name} ${args.join(" ")}`.trim(),
      )
      expect(order).toEqual([
        "qm shutdown 120144 --timeout 900",
        `qm migrate 120144 ${TARGET} --with-local-disks --targetstorage local-lvm --migration_type secure`,
        `pvesh --noproxy create /nodes/${TARGET}/qemu/120144/status/start`,
      ])
      expect(result.state.vm_node).toBe(TARGET)
      expect(result.state.vm_status).toBe("running")
    },
  )

  // Intent: HOO-997 owns the snippet on pve-node-2 (resource-k8s:snippet-node). The move never
  // copies it: it refuses before anything stops when the snippet is missing or differs.
  it.each([
    ["plan", null],
    ["move", null],
    ["offline", null],
    ["plan", "other"],
    ["move", "other"],
    ["offline", "other"],
  ])(
    "%s refuses when the snippet on pve-node-2 is missing or different (%s), before anything changes",
    (mode, snippet) => {
      const result = run(mode as "plan" | "move" | "offline", (state) => {
        state.target_snippet = snippet
      })
      expect(result.status).not.toBe(0)
      expect(result.output).toContain("resource-k8s:snippet-node")
      expect(changed(result.calls)).toEqual([])
      expect(result.state.vm_node).toBe("pve-next")
      expect(result.state.vm_status).toBe("running")
    },
  )

  it("offline mode stops after a failed migration: the VM stays stopped on pve-next and is not started", () => {
    const result = run("offline", (state) => {
      state.migrate_rc = 1
    })
    expect(result.status).not.toBe(0)
    expect(asRun(result.calls).flat()).not.toContain("create")
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("stopped")
  })
})

// Intent: HOO-544 route A, the captain's choice: one planned restart gives k8s-main a CPU type
// both nodes have, then the move runs online, and the offline copy stays as the fallback.
needsAnsible(describe)("move-node route A", () => {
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
    const order = changed(result.calls).map(([name, ...args]) =>
      `${name} ${args.join(" ")}`.trim(),
    )
    expect(order).toEqual([
      `qm migrate 120144 ${TARGET} --with-local-disks --targetstorage local-lvm --migration_type secure --online`,
    ])
    expect(result.state.vm_node).toBe(TARGET)
    expect(result.state.vm_status).toBe("running")
  })

  it("an aborted online move stops with the reason and never stops or copies the VM offline", () => {
    const result = run("move", (state) => {
      state.online_migrate_rc = 1
    })
    expect(result.status).not.toBe(0)
    // The stop is a failed task that carries the reason, not any later failure.
    expect(result.output).toMatch(
      /fatal: \[localhost\]: FAILED! => .*stays running on pve-next/,
    )
    const order = changed(result.calls).map(([name, ...args]) =>
      `${name} ${args.join(" ")}`.trim(),
    )
    expect(order).toEqual([
      `qm migrate 120144 ${TARGET} --with-local-disks --targetstorage local-lvm --migration_type secure --online`,
    ])
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("running")
  })

  it("move refuses while k8s-main still has the host CPU type, before anything changes", () => {
    const result = run("move", (state) => {
      state.cpu = "host"
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("Run move-node restart first")
    expect(changed(result.calls)).toEqual([])
    expect(result.state.vm_node).toBe("pve-next")
    expect(result.state.vm_status).toBe("running")
  })

  it("move refuses a stopped VM, before anything changes", () => {
    const result = run("move", (state) => {
      state.vm_status = "stopped"
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain("or start the VM if it stopped")
    expect(changed(result.calls)).toEqual([])
  })

  it("plan says the online move waits for the restart while the CPU type is host", () => {
    const result = run("plan", (state) => {
      state.cpu = "host"
    })
    expect(result.status).toBe(0)
    expect(result.output).toContain("run restart first")
    expect(changed(result.calls)).toEqual([])
  })

  it("plan refuses when a node lacks a flag of the shared CPU type, before anything changes", () => {
    const result = run("plan", (state) => {
      state.flags[TARGET] = NO_AVX2
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      `${TARGET} does not run the shared CPU type x86-64-v3`,
    )
    expect(result.output).toContain("its CPU lacks avx2")
    expect(changed(result.calls)).toEqual([])
  })

  it("restart refuses when a node lacks a flag of the shared CPU type, before the VM stops", () => {
    const result = run("restart", (state) => {
      state.cpu = "host"
      state.flags[TARGET] = NO_AVX2
    })
    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "does not run the shared CPU type x86-64-v3",
    )
    expect(changed(result.calls)).toEqual([])
    expect(result.state.cpu).toBe("host")
    expect(result.state.vm_status).toBe("running")
  })

  it("restarts k8s-main once with the shared CPU type and leaves it running on pve-next", () => {
    const result = run("restart", (state) => {
      state.cpu = "host"
    })
    expect(result.status).toBe(0)
    const order = changed(result.calls).map(([name, ...args]) =>
      `${name} ${args.join(" ")}`.trim(),
    )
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
      state.cpu = "host"
      state.start_rc = 1
    })
    expect(result.status).not.toBe(0)
    expect(result.state.cpu).toBe(SHARED_CPU)
    expect(result.state.vm_status).toBe("stopped")
  })
})
