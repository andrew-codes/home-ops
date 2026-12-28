import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const deploy = path.join(__dirname, "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Result = {
  status: number | null
  output: string
  calls: string[]
  dir: string
  // One entry per middleware connection the script opened.
  connections: number
}

type Host = {
  users?: unknown[]
  acltype?: string
  acl?: unknown[]
  // ACL of every existing path under the root; null means the dataset holds
  // no file yet.
  fileAcl?: unknown[] | null
  // ACL of single paths, by path under the root, in place of fileAcl.
  pathAcls?: Record<string, unknown[]>
  // The NAS accepts a setacl below the root but does not keep it.
  dropPathWrites?: boolean
  // The NAS refuses every setacl below the root after this many have worked.
  failPathWritesAfter?: number
  // Files of the dataset, in place of TREE_FILES.
  files?: string[]
  // The file is deleted, as by Home Assistant, when this call reaches it.
  vanish?: { on: "getacl" | "setacl"; path: string }
  // Files Home Assistant replaces once this many paths below the root have been
  // written: each new file gets what its directory passes on.
  replace?: { after: number; paths: string[] }
  // Files created once the first path below the root has been written.
  appear?: string[]
  batches?: number
  groups?: unknown[]
  firstmateUser?: string
  nfsShares?: unknown[]
  smbShares?: unknown[]
  snapshotTasks?: unknown[]
  smb?: { enable: boolean; state: string }
  // Quota in bytes; null means no quota. Defaults to the wanted 150 GiB.
  quota?: number | null
}

// The quota the deployment sets for the dataset, read from its vars.
const QUOTA: number = (
  parse(
    fs.readFileSync(path.join(deploy, "vars", "cloudsync.yml"), "utf8"),
  ) as {
    truenas_dataset_properties: Record<string, { quota?: number }>
  }
).truenas_dataset_properties["fast/nfs/home-assistant-config"].quota!

const ace = (
  tag: string,
  id: number | null,
  basic: string,
  flags = "INHERIT",
) => ({
  tag,
  id,
  type: "ALLOW",
  perms: { BASIC: basic },
  flags: { BASIC: flags },
  who: null,
})

const DEFAULT_ACL = [
  ace("owner@", null, "FULL_CONTROL"),
  ace("group@", null, "MODIFY"),
]
const USER = {
  id: 1,
  uid: 1000,
  username: "captain",
  smb: true,
  locked: false,
  group: { id: 10, bsdgrp_gid: 1000 },
  groups: [3],
}
const FIRSTMATE = {
  id: 2,
  uid: 1001,
  username: "firstmate",
  smb: true,
  locked: false,
  group: { id: 11, bsdgrp_gid: 1001 },
  groups: [3],
}
// builtin_users, TrueNAS's group for every local account.
const GROUPS = [
  { id: 3, gid: 545 },
  { id: 10, gid: 1000 },
  { id: 11, gid: 1001 },
]
const ROOT = "/mnt/fast/nfs/home-assistant-config"
const SCRIPT = path.join(deploy, "files", "add-user-to-acls.py")
// The files the stand-in NAS holds under the root, besides the root itself.
const TREE_FILES = [
  "configuration.yaml",
  ".storage/core.config",
  ".git/objects/ab/1234",
]
const TREE_PATHS = [
  ".storage",
  ".storage/core.config",
  ".git",
  ".git/objects",
  ".git/objects/ab",
  ".git/objects/ab/1234",
  "configuration.yaml",
]
const FOLDERS = TREE_PATHS.filter((p) => !TREE_FILES.includes(p))
// A file ACL the deploy account already edits through, so a test about the
// root does not also trigger the file step.
const FILE_ACL_CAPTAIN = [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")]

// A stand-in NAS: a midclt that keeps one ACL per path, the way the NAS does: a
// setacl changes only the path it names, and a later getacl reads it back. It
// logs every call and rejects flags the real midclt does not have, a recursive
// setacl (it would drop each path's own entries) and filesystem.add_to_acl (it
// writes nothing when the root already holds the entry). The script's
// truenas_api_client is a stand-in that reaches the same NAS through it. Pass an
// earlier result to use the same NAS state again.
const standIn = (host: Host = {}, prior?: Result) => {
  const dir =
    prior?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "truenas-hac-"))
  if (!prior) tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  const tree = path.join(dir, "tree")
  const state = path.join(dir, "state")
  const log = path.join(dir, "calls.log")
  fs.rmSync(log, { force: true })
  fs.rmSync(path.join(dir, "path-writes"), { force: true })
  if (!prior) {
    fs.mkdirSync(bin)
    fs.mkdirSync(state)
    if (host.fileAcl !== null) {
      ;(host.files ?? TREE_FILES).forEach((f) => {
        fs.mkdirSync(path.dirname(path.join(tree, f)), { recursive: true })
        fs.writeFileSync(path.join(tree, f), "")
      })
    } else {
      fs.mkdirSync(tree)
    }
  }
  const config = path.join(dir, "config.json")
  fs.writeFileSync(
    config,
    JSON.stringify({
      log,
      state,
      root: ROOT,
      tree,
      users: host.users ?? (host.firstmateUser ? [USER, FIRSTMATE] : [USER]),
      groups: host.groups ?? GROUPS,
      acltype: host.acltype ?? "NFS4",
      acl: host.acl ?? DEFAULT_ACL,
      fileAcl: host.fileAcl ?? FILE_ACL_CAPTAIN,
      pathAcls: host.pathAcls ?? {},
      dropPathWrites: host.dropPathWrites ?? false,
      failAfter: host.failPathWritesAfter ?? null,
      vanish: host.vanish ?? null,
      appear: host.appear ?? [],
      replace: host.replace ?? null,
      nfs: host.nfsShares ?? [],
      smb: host.smbShares ?? [],
      snap: host.snapshotTasks ?? [],
      service: [
        {
          service: "cifs",
          ...(host.smb ?? { enable: true, state: "RUNNING" }),
        },
      ],
      dataset: [
        {
          id: "fast/nfs/home-assistant-config",
          quota: { parsed: host.quota === undefined ? QUOTA : host.quota },
        },
      ],
    }),
  )
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/usr/bin/env python3
import json, os, sys
cfg = json.load(open('${config}'))
args = sys.argv[1:]
if not args or args[0] != "call":
    sys.exit(2)
args = args[1:]
job = False
if args[0] == "-j":
    job = True
    args = args[1:]
if args[0].startswith("-"):
    print("midclt: unrecognized flag " + args[0], file=sys.stderr)
    sys.exit(2)
with open(cfg["log"], "a") as f:
    f.write(" ".join(args) + "\\n")
method = args[0]

def vanish(on, p):
    if cfg["vanish"] == {"on": on, "path": key(p)} and os.path.exists(p):
        os.remove(p)
        print("[ENOENT] Path " + p + " not found", file=sys.stderr)
        sys.exit(1)

def key(p):
    if p == cfg["root"]:
        return "__root__"
    if p.startswith(cfg["tree"] + "/"):
        return p[len(cfg["tree"]) + 1:]
    print("no such path " + p, file=sys.stderr)
    sys.exit(1)

def state_file(k):
    return os.path.join(cfg["state"], k.replace("/", "%"))

def getacl(p):
    k = key(p)
    if os.path.exists(state_file(k)):
        return json.load(open(state_file(k)))
    if k == "__root__":
        return {"acltype": cfg["acltype"], "acl": cfg["acl"]}
    return {"acltype": "NFS4", "acl": cfg["pathAcls"].get(k, cfg["fileAcl"])}

if method == "user.query":
    print(json.dumps(cfg["users"]))
elif method == "group.query":
    print(json.dumps(cfg["groups"]))
elif method == "pool.dataset.query":
    print(json.dumps(cfg["dataset"]))
elif method == "service.query":
    print(json.dumps(cfg["service"]))
elif method == "filesystem.getacl":
    vanish("getacl", args[1])
    print(json.dumps(getacl(args[1])))
elif method == "sharing.nfs.query":
    print(json.dumps(cfg["nfs"]))
elif method == "sharing.smb.query":
    print(json.dumps(cfg["smb"]))
elif method == "pool.snapshottask.query":
    print(json.dumps(cfg["snap"]))
elif method == "filesystem.setacl":
    if not job:
        print("filesystem.setacl needs -j", file=sys.stderr)
        sys.exit(1)
    body = json.loads(args[1])
    if body["options"].get("recursive"):
        print("a recursive setacl drops each path's own entries", file=sys.stderr)
        sys.exit(1)
    k = key(body["path"])
    if k != "__root__":
        vanish("setacl", body["path"])
        for new in cfg["appear"]:
            new = os.path.join(cfg["tree"], new)
            if not os.path.exists(new):
                os.makedirs(os.path.dirname(new), exist_ok=True)
                open(new, "w").close()
        if body["options"].get("validate_effective_acl", True):
            print("[EPERM] validate_effective_acl refuses " + k, file=sys.stderr)
            sys.exit(1)
        counter = os.path.join(cfg["state"], "..", "path-writes")
        done = int(open(counter).read()) if os.path.exists(counter) else 0
        if cfg["failAfter"] is not None and done >= cfg["failAfter"]:
            print("[EFAULT] the NAS refused " + k, file=sys.stderr)
            sys.exit(1)
        open(counter, "w").write(str(done + 1))
    if not (k != "__root__" and cfg["dropPathWrites"]):
        json.dump({"acltype": "NFS4", "acl": body["dacl"]}, open(state_file(k), "w"))
    if k != "__root__" and cfg["replace"] and done + 1 == cfg["replace"]["after"]:
        for new in cfg["replace"]["paths"]:
            parent = os.path.dirname(os.path.join(cfg["tree"], new))
            passed = [e for e in getacl(parent if parent != cfg["tree"] else cfg["root"])["acl"]
                      if e["flags"]["BASIC"] == "INHERIT" and e["tag"] == "USER"]
            acl = cfg["fileAcl"] + [e for e in passed if e not in cfg["fileAcl"]]
            json.dump({"acltype": "NFS4", "acl": acl}, open(state_file(new), "w"))
    print("{}")
elif method == "service.control":
    if not job:
        print("service.control needs -j", file=sys.stderr)
        sys.exit(1)
    print("{}")
elif method in ("service.update", "pool.dataset.update", "sharing.nfs.create", "sharing.smb.create", "pool.snapshottask.create"):
    print("{}")
else:
    print("unexpected midclt call: " + " ".join(args), file=sys.stderr)
    sys.exit(1)
`,
    { mode: 0o755 },
  )
  const client = path.join(bin, "truenas_api_client")
  fs.mkdirSync(client, { recursive: true })
  fs.writeFileSync(
    path.join(client, "__init__.py"),
    `import json, os, subprocess

class ClientException(Exception):
    pass

class Client:
    def __enter__(self):
        with open(os.environ["STAND_IN_CONNECTIONS"], "a") as f:
            f.write("connect\\n")
        return self

    def __exit__(self, *error):
        return False

    def call(self, method, *params, job=False):
        words = [p if isinstance(p, str) else json.dumps(p) for p in params]
        done = subprocess.run(
            ["midclt", "call", *(["-j"] if job else []), method, *words],
            capture_output=True, text=True,
        )
        if done.returncode != 0:
            raise ClientException(done.stderr.strip())
        return json.loads(done.stdout)
`,
  )
  const connections = path.join(dir, "connections.log")
  fs.rmSync(connections, { force: true })
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    PYTHONPATH: bin,
    PYTHONDONTWRITEBYTECODE: "1",
    STAND_IN_CONNECTIONS: connections,
  }
  const lines = (file: string): string[] =>
    fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []
  return {
    dir,
    tree,
    state,
    env,
    calls: () => lines(log),
    connections: () => lines(connections).length,
  }
}

// Runs tasks/home-assistant-config.yml against it. Needs ansible-playbook and
// python3.
const runPlay = (host: Host = {}, prior?: Result): Result => {
  const nas = standIn(host, prior)
  const { dir, tree } = nas
  const playbook = path.join(dir, "play.yml")
  fs.writeFileSync(
    playbook,
    `---
- hosts: localhost
  gather_facts: no
  connection: local
  vars_files:
    - ${path.join(deploy, "vars", "home-assistant-config.yml")}
    - ${path.join(deploy, "vars", "cloudsync.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", "home-assistant-config.yml")}
`,
  )
  // The script runs from a folder whose name has a space, as one does under
  // Application Support: the task must quote the path it hands to Ansible.
  const spacedScript = path.join(dir, "acl scripts", path.basename(SCRIPT))
  fs.mkdirSync(path.dirname(spacedScript), { recursive: true })
  fs.copyFileSync(SCRIPT, spacedScript)
  const result = spawnSync(
    "ansible-playbook",
    [
      playbook,
      "-e",
      JSON.stringify({
        ansible_user: "captain",
        observability_host: "10.5.90.20",
        health_dir: dir,
        truenas_hac_find_become: "false",
        truenas_firstmate_user: host.firstmateUser ?? "",
        truenas_hac_walk_path: tree,
        truenas_hac_acl_script: spacedScript,
      }),
      ...(host.batches ? ["-e", `truenas_hac_batches=${host.batches}`] : []),
    ],
    {
      encoding: "utf8",
      env: {
        ...nas.env,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
      },
    },
  )
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: nas.calls(),
    connections: nas.connections(),
    dir,
  }
}

const writes = (calls: string[]): string[] =>
  calls.filter((call) =>
    /^(filesystem\.setacl|pool\.dataset\.update|service\.(update|control)|sharing\..*\.create|pool\.snapshottask\.create)/.test(
      call,
    ),
  )

const body = (call: string): Record<string, any> =>
  JSON.parse(call.slice(call.indexOf("{")))

const GRANTED = {
  firstmateUser: "firstmate",
  acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
}

const FILES = [
  "configuration.yaml",
  ".storage/core.config",
  ".storage/lovelace",
  "www/card.js",
]

// These tests need no Ansible. Their block has the name of the marked one below, so that a run of one test by its
// name still finds it.
describe("home-assistant-config tasks", () => {
  it("wants a quota that holds the 73 GiB of config with headroom", () => {
    // 78511312896 bytes measured, and the migration preflight wants 25% on top.
    expect(QUOTA).toBeGreaterThanOrEqual(Math.ceil(78511312896 * 1.25))
  })

  describe("the firstmate account", () => {
    const PATHS = [...FILES, ".storage", "www"]
    const holds = (acl: any[]) => acl.some((e) => e.id === 1001)
    // Runs the script's three batches on the stand-in, without the play, and
    // says whether all of them finished.
    const walk = (host: Host) => {
      // The play adds the root entry before the script runs.
      const acl = [...GRANTED.acl, ace("USER", 1001, "FULL_CONTROL")]
      const nas = standIn({ ...GRANTED, acl, files: FILES, ...host })
      const pass = path.join(nas.dir, "pass.json")
      const finished = [1, 2, 3].every(
        (batch) =>
          spawnSync(
            "python3",
            [
              SCRIPT,
              nas.tree,
              path.join(nas.tree, ".storage/core.config"),
              pass,
              String(batch),
              "3",
              "1001",
            ],
            { env: nas.env },
          ).status === 0,
      )
      const unwritten = PATHS.filter((p) => {
        const state = path.join(nas.state, p.replaceAll("/", "%"))
        return !(
          fs.existsSync(state) &&
          holds(JSON.parse(fs.readFileSync(state, "utf8")).acl)
        )
      })
      return { finished, unwritten, pass }
    }

    // The next deploy must know that a pass is unfinished, wherever it stopped:
    // the state file is there, with the accounts, whenever a path was not
    // written.
    it("has the state file on disk at every point a pass can stop", () => {
      for (let stop = 0; stop < PATHS.length; stop++) {
        const { finished, unwritten, pass } = walk({
          failPathWritesAfter: stop,
        })

        expect(finished).toBe(false)
        expect(unwritten).toHaveLength(PATHS.length - stop)
        expect(JSON.parse(fs.readFileSync(pass, "utf8")).uids).toEqual([1001])
      }
    })

    // Home Assistant replaces files while the pass runs.
    it("leaves no path without the entry, whenever a file is replaced", () => {
      for (let after = 1; after <= PATHS.length; after++) {
        for (const file of FILES) {
          const { finished, unwritten } = walk({
            replace: { after, paths: [file] },
          })

          expect({ after, file, finished, unwritten }).toEqual({
            after,
            file,
            finished: true,
            unwritten: [],
          })
        }
      }
    })
  })
})

needsAnsible(describe)("home-assistant-config tasks", () => {
  it("raises a dataset quota that is lower than the wanted one", () => {
    const result = runPlay({ quota: 10737418240 })

    expect(result.status).toBe(0)
    const updates = writes(result.calls).filter((c) =>
      c.startsWith("pool.dataset.update"),
    )
    expect(updates).toHaveLength(1)
    expect(updates[0]).toContain("fast/nfs/home-assistant-config")
    expect(body(updates[0])).toEqual({ quota: QUOTA })
    expect(result.output).toContain(`raised from 10737418240 to ${QUOTA}`)
  })

  it.each([
    ["the wanted one", QUOTA],
    ["higher", QUOTA * 2],
    ["not set", null],
  ])("leaves a quota that is %s", (_name, quota) => {
    const result = runPlay({ quota })

    expect(result.status).toBe(0)
    expect(
      writes(result.calls).filter((c) => c.startsWith("pool.dataset.update")),
    ).toEqual([])
  })

  it("creates the ACL entry, both shares and the snapshot task on a fresh dataset", () => {
    const result = runPlay()

    expect(result.status).toBe(0)
    const made = writes(result.calls)
    expect(made.map((c) => c.split(" ")[0])).toEqual([
      "filesystem.setacl",
      "sharing.nfs.create",
      "sharing.smb.create",
      "pool.snapshottask.create",
    ])
    const setacl = body(made[0])
    expect(setacl.path).toBe("/mnt/fast/nfs/home-assistant-config")
    expect(setacl.dacl).toHaveLength(3)
    expect(setacl.dacl[2]).toEqual({
      tag: "USER",
      id: 1000,
      type: "ALLOW",
      perms: { BASIC: "FULL_CONTROL" },
      flags: { BASIC: "INHERIT" },
    })
    // the existing entries are kept, without the read-only "who" key
    expect(setacl.dacl[0]).toEqual({
      tag: "owner@",
      id: null,
      type: "ALLOW",
      perms: { BASIC: "FULL_CONTROL" },
      flags: { BASIC: "INHERIT" },
    })
    expect(body(made[1])).toMatchObject({
      path: "/mnt/fast/nfs/home-assistant-config",
      hosts: ["10.5.90.20"],
      networks: [],
      maproot_user: "root",
      maproot_group: "root",
    })
    expect(body(made[2])).toMatchObject({
      name: "home-assistant-config",
      path: "/mnt/fast/nfs/home-assistant-config",
    })
    expect(body(made[3])).toMatchObject({
      dataset: "fast/nfs/home-assistant-config",
      recursive: false,
      naming_schema: "auto-%Y-%m-%d_%H-%M",
    })
  })

  it("changes nothing when everything is in place", () => {
    const result = runPlay({
      acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
      nfsShares: [
        {
          id: 1,
          path: "/mnt/fast/nfs/home-assistant-config",
          hosts: ["10.5.90.20"],
          networks: [],
          maproot_user: "root",
          maproot_group: "root",
          mapall_user: null,
          mapall_group: null,
          enabled: true,
        },
      ],
      smbShares: [
        {
          id: 2,
          name: "home-assistant-config",
          path: "/mnt/fast/nfs/home-assistant-config",
          enabled: true,
        },
      ],
      snapshotTasks: [{ id: 3, dataset: "fast/nfs/home-assistant-config" }],
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toMatch(/changed=0\b/)
    expect(result.output).not.toContain("DRIFT")
  })

  it("reports drifted shares without changing them", () => {
    const result = runPlay({
      acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
      nfsShares: [
        {
          id: 1,
          path: "/mnt/fast/nfs/home-assistant-config",
          hosts: ["10.5.90.21"],
          networks: ["10.5.0.0/16"],
          maproot_user: null,
          maproot_group: null,
          mapall_user: null,
          mapall_group: null,
          enabled: false,
        },
      ],
      smbShares: [
        {
          id: 2,
          name: "other-name",
          path: "/mnt/fast/nfs/home-assistant-config",
          enabled: false,
        },
      ],
      snapshotTasks: [{ id: 3, dataset: "fast/nfs/home-assistant-config" }],
    })

    expect(result.status).toBe(0)
    expect(writes(result.calls)).toEqual([])
    expect(result.output).toContain("maproot is None:None, not root:root")
    expect(result.output).toContain("hosts are 10.5.90.21, not 10.5.90.20")
    expect(result.output).toContain("networks are 10.5.0.0/16")
    expect(result.output).toContain("share is disabled")
    expect(result.output).toContain(
      "share for the path is named other-name, not home-assistant-config",
    )
    expect(result.output).toContain("share other-name is disabled")
  })

  it("enables and starts the SMB service when it is off", () => {
    const result = runPlay({ smb: { enable: false, state: "STOPPED" } })

    expect(result.status).toBe(0)
    expect(writes(result.calls).slice(0, 2)).toEqual([
      'service.update cifs {"enable": true}',
      "service.control START cifs {}",
    ])
  })

  it("fails before writing anything when the user does not exist", () => {
    const result = runPlay({ users: [] })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain('The TrueNAS user "captain" does not exist')
    expect(writes(result.calls)).toEqual([])
  })

  describe("the firstmate account", () => {
    const BUILTIN_USERS_MODIFY = ace("GROUP", 545, "MODIFY")
    const aclWrites = (calls: string[]) =>
      calls.filter((c) => c.startsWith("filesystem.setacl"))

    it("only reports an account that a group entry already covers", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, BUILTIN_USERS_MODIFY],
        fileAcl: [...DEFAULT_ACL, BUILTIN_USERS_MODIFY],
      })

      expect(result.status).toBe(0)
      expect(aclWrites(result.calls)).toEqual([])
      expect(result.output).toContain(
        "dataset ACL for firstmate: root already lets it edit (GROUP 545), left as is; existing files already let it edit (GROUP 545), left as is",
      )
    })

    it("adds an entry at the root and to every existing path, and keeps every entry", () => {
      const own = ace("USER", 4242, "READ", "NOINHERIT")
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        pathAcls: { ".git/objects/ab/1234": [...FILE_ACL_CAPTAIN, own] },
      })

      expect(result.status).toBe(0)
      const [root, ...paths] = aclWrites(result.calls)
      expect(body(root).path).toBe(ROOT)
      expect(body(root).dacl).toHaveLength(4)
      expect(body(root).dacl[3]).toEqual({
        tag: "USER",
        id: 1001,
        type: "ALLOW",
        perms: { BASIC: "FULL_CONTROL" },
        flags: { BASIC: "INHERIT" },
      })
      expect(
        body(root)
          .dacl.slice(0, 3)
          .map((e: any) => e.tag + e.id),
      ).toEqual(["owner@null", "group@null", "USER1000"])
      expect(paths).toHaveLength(TREE_PATHS.length)
      paths.forEach((c) =>
        expect(body(c).options).toEqual({
          recursive: false,
          validate_effective_acl: false,
        }),
      )
      const byPath = Object.fromEntries(
        paths.map((c) => [body(c).path.split("/tree/")[1], body(c).dacl]),
      )
      expect(Object.keys(byPath).sort()).toEqual([...TREE_PATHS].sort())
      // the path's own entries stay, and one entry is added to each
      expect(
        byPath[".git/objects/ab/1234"].map((e: any) => e.tag + e.id),
      ).toEqual([
        "owner@null",
        "group@null",
        "USER1000",
        "USER4242",
        "USER1001",
      ])
      expect(byPath[".storage"].at(-1).flags).toEqual({ BASIC: "INHERIT" })
      expect(byPath[".storage/core.config"].at(-1)).toEqual({
        tag: "USER",
        id: 1001,
        type: "ALLOW",
        perms: { BASIC: "FULL_CONTROL" },
        flags: { BASIC: "NOINHERIT" },
      })
      expect(result.output).toContain(
        `dataset ACL for firstmate: root entry added; entry added to existing files (${TREE_PATHS.length} of ${TREE_PATHS.length} paths)`,
      )
      expect(result.output).toContain(
        "dataset ACL for captain: root already lets it edit (USER 1000), left as is; existing files already let it edit (USER 1000), left as is",
      )
    })

    // Paths below the root, in the order they were written.
    const written = (calls: string[]): string[] =>
      aclWrites(calls)
        .map((c) => body(c).path.split("/tree/")[1])
        .filter(Boolean)

    // Folders come first so new files inherit; the sample file comes last.
    it("writes the folders first and the sample file last", () => {
      const result = runPlay(GRANTED)

      expect(result.status).toBe(0)
      const order = written(result.calls)
      // The sample is the file the play reads before it runs the script.
      const sample = result.calls
        .find((c) => c.startsWith("filesystem.getacl") && c.includes("/tree/"))
        ?.split("/tree/")[1]
      expect(TREE_FILES).toContain(sample)
      expect(order.at(-1)).toBe(sample)
      expect(order.slice(0, FOLDERS.length).sort()).toEqual([...FOLDERS].sort())
    })

    // The pass shows its progress: one line as each batch ends, each batch on
    // one middleware connection.
    it("prints progress over 20 batches, each on one middleware connection", () => {
      const result = runPlay(GRANTED)

      expect(result.status).toBe(0)
      expect(result.connections).toBe(20)
      for (let batch = 1; batch <= 20; batch++) {
        expect(result.output).toContain(`Progress of batch ${batch} of 20`)
      }
      expect(result.output).toContain(
        `${TREE_PATHS.length} of ${TREE_PATHS.length} paths reached, ${TREE_PATHS.length} given an entry, 0 gone`,
      )
    })

    // A path that disappears is skipped and counted, not an error.
    it.each(["getacl", "setacl"] as const)(
      "skips and counts a file that disappears at its %s",
      (on) => {
        const result = runPlay({
          ...GRANTED,
          batches: 3,
          vanish: { on, path: "configuration.yaml" },
        })

        expect(result.status).toBe(0)
        const left = TREE_PATHS.length - 1
        expect(result.output).toContain(
          `entry added to existing files (${left} of ${left} paths, 1 gone)`,
        )
      },
    )

    it("finishes without the sample file when it disappears", () => {
      const result = runPlay({
        ...GRANTED,
        batches: 3,
        files: ["configuration.yaml", ".storage/core.config"],
        vanish: { on: "setacl", path: ".storage/core.config" },
      })

      expect(result.status).toBe(0)
      expect(result.output).toContain(
        "entry added to existing files (2 of 2 paths, 1 gone)",
      )
    })

    // Paths created during the run are listed again and written before the
    // sample file.
    it("writes the paths created during the run before the sample file", () => {
      const result = runPlay({
        ...GRANTED,
        batches: 3,
        appear: ["custom_components/brands/icon.png"],
      })

      expect(result.status).toBe(0)
      const order = written(result.calls)
      expect(order).toEqual(
        expect.arrayContaining([
          "custom_components",
          "custom_components/brands",
          "custom_components/brands/icon.png",
        ]),
      )
      expect(TREE_FILES).toContain(order.at(-1))
      expect(order).toHaveLength(TREE_PATHS.length + 3)
    })

    // A stopped pass, then Home Assistant replaces the files the next deploy can
    // pick as its sample, so the sample holds the entry.
    it("resumes a stopped pass when the sample file already holds the entry", () => {
      const stopped = runPlay({
        ...GRANTED,
        batches: 3,
        files: FILES,
        // .storage and www, then nothing
        failPathWritesAfter: 2,
      })
      expect(stopped.status).not.toBe(0)
      for (const file of FILES.filter((f) => f.includes("/"))) {
        fs.writeFileSync(
          path.join(stopped.dir, "state", file.replaceAll("/", "%")),
          JSON.stringify({
            acltype: "NFS4",
            acl: [...FILE_ACL_CAPTAIN, ace("USER", 1001, "FULL_CONTROL")],
          }),
        )
      }

      const next = runPlay({ ...GRANTED, batches: 3 }, stopped)

      expect(next.status).toBe(0)
      expect(written(next.calls)).toEqual(["configuration.yaml"])
      expect(next.output).toContain(
        "entry added to existing files (1 of 6 paths)",
      )
      const third = runPlay({ ...GRANTED, batches: 3 }, next)
      expect(third.connections).toBe(0)
    })

    it("writes nothing on a second run", () => {
      const first = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
      })
      expect(aclWrites(first.calls).length).toBeGreaterThan(0)

      const second = runPlay(
        {
          firstmateUser: "firstmate",
          acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        },
        first,
      )

      expect(second.status).toBe(0)
      expect(aclWrites(second.calls)).toEqual([])
      expect(second.output).toContain(
        "dataset ACL for firstmate: root already lets it edit (USER 1001), left as is; existing files already let it edit (USER 1001), left as is",
      )
    })

    it("still reaches existing files when the root already holds the entry", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [
          ...DEFAULT_ACL,
          ace("USER", 1000, "FULL_CONTROL"),
          ace("USER", 1001, "FULL_CONTROL"),
        ],
      })

      expect(result.status).toBe(0)
      const made = aclWrites(result.calls)
      expect(made).toHaveLength(TREE_PATHS.length)
      expect(made.every((c) => body(c).path !== ROOT)).toBe(true)
    })

    it("finishes the tree on the next run when a run stops after some paths", () => {
      const stopped = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        failPathWritesAfter: TREE_PATHS.length - 1,
      })
      expect(stopped.status).not.toBe(0)
      expect(aclWrites(stopped.calls).slice(1)).toHaveLength(TREE_PATHS.length)
      expect(stopped.output).toContain("the NAS refused")

      const next = runPlay(
        {
          firstmateUser: "firstmate",
          acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        },
        stopped,
      )

      expect(next.status).toBe(0)
      const left = aclWrites(next.calls).map(
        (c) => body(c).path.split("/tree/")[1],
      )
      // only the sample file is left: it is written last, so a covered sample
      // means every other path was written
      expect(left).toHaveLength(1)
      expect(TREE_FILES).toContain(left[0])
      const third = runPlay(
        {
          firstmateUser: "firstmate",
          acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        },
        next,
      )
      expect(aclWrites(third.calls)).toEqual([])
    })

    it("names the path and the middleware's error when a write is refused", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        failPathWritesAfter: 0,
      })

      expect(result.status).not.toBe(0)
      expect(result.output).toMatch(
        /the middleware refused \S+\/tree\/\S+: \[EFAULT\] the NAS refused/,
      )
    })

    it("adds only to the root when the dataset holds no file yet", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        fileAcl: null,
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
      })

      expect(result.status).toBe(0)
      expect(aclWrites(result.calls).map((c) => body(c).path)).toEqual([ROOT])
      expect(result.output).toContain("no existing file to check")
    })

    it("fails when an account still cannot edit the file after the entries were added", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        dropPathWrites: true,
      })

      expect(result.status).not.toBe(0)
      expect(result.output).toContain("firstmate")
      expect(result.output).toContain("still cannot edit")
    })

    it("reports an account that a write DENY blocks and adds nothing for it", () => {
      const deny = { ...ace("USER", 1001, "MODIFY"), type: "DENY" }
      const acl = [deny, ...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")]
      const result = runPlay({
        firstmateUser: "firstmate",
        acl,
        fileAcl: [deny, ...FILE_ACL_CAPTAIN],
      })

      expect(result.status).toBe(0)
      expect(aclWrites(result.calls)).toEqual([])
      expect(result.output).toContain(
        "dataset ACL for firstmate: BLOCKED by a DENY entry (USER 1001), nothing added; sample file BLOCKED by a DENY entry (USER 1001), nothing added",
      )
    })

    it("does not count a DENY of read rights as blocking an account a group entry covers", () => {
      const deny = { ...ace("USER", 1001, "READ"), type: "DENY" }
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [deny, ...DEFAULT_ACL, BUILTIN_USERS_MODIFY],
        fileAcl: [deny, ...DEFAULT_ACL, BUILTIN_USERS_MODIFY],
      })

      expect(result.status).toBe(0)
      expect(aclWrites(result.calls)).toEqual([])
      expect(result.output).not.toContain("BLOCKED")
    })

    it("fails naming every missing account and creates none", () => {
      const result = runPlay({ firstmateUser: "firstmate", users: [] })

      expect(result.status).not.toBe(0)
      expect(result.output).toContain(
        'The TrueNAS user "captain" does not exist',
      )
      expect(result.output).toContain(
        'The TrueNAS user "firstmate" does not exist',
      )
      expect(result.calls.filter((c) => /create|setacl/.test(c))).toEqual([])
    })

    it("fails when only the firstmate account is missing", () => {
      const result = runPlay({ firstmateUser: "firstmate", users: [USER] })

      expect(result.status).not.toBe(0)
      expect(result.output).toContain(
        'The TrueNAS user "firstmate" does not exist',
      )
      expect(result.output).not.toContain('user "captain" does not exist')
      expect(writes(result.calls)).toEqual([])
    })
  })

  it("fails when the dataset has POSIX ACLs", () => {
    const result = runPlay({ acltype: "POSIX1E" })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("has POSIX ACLs")
    expect(writes(result.calls)).toEqual([])
  })
})
