import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const deploy = path.join(__dirname, "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Result = { status: number | null; output: string; calls: string[] }

type Host = {
  users?: unknown[]
  acltype?: string
  acl?: unknown[]
  // ACL of the deep existing file; none means the dataset holds no file yet.
  fileAcl?: unknown[] | null
  groups?: unknown[]
  firstmateUser?: string
  nfsShares?: unknown[]
  smbShares?: unknown[]
  snapshotTasks?: unknown[]
  smb?: { enable: boolean; state: string }
  // Quota in bytes; null means no quota. Defaults to the wanted 150 GiB.
  quota?: number | null
}

const QUOTA = 161061273600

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
const DEEP_FILE = "/mnt/fast/nfs/home-assistant-config/.storage/core.config"
// A file ACL the deploy account already edits through, so a test about the
// root does not also trigger the file step.
const FILE_ACL_CAPTAIN = [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")]

// Runs tasks/home-assistant-config.yml against a stand-in midclt that prints
// the given host state and logs every call. Rejects flags the real midclt does
// not have. Needs ansible-playbook.
const runPlay = (host: Host = {}): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-hac-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const file = (name: string, value: unknown) => {
    const p = path.join(dir, `${name}.json`)
    fs.writeFileSync(p, JSON.stringify(value))
    return p
  }
  const users = file(
    "users",
    host.users ?? (host.firstmateUser ? [USER, FIRSTMATE] : [USER]),
  )
  const acl = file("acl", {
    acltype: host.acltype ?? "NFS4",
    acl: host.acl ?? DEFAULT_ACL,
  })
  const fileAcl = file("fileacl", {
    acltype: "NFS4",
    acl: host.fileAcl === undefined ? FILE_ACL_CAPTAIN : host.fileAcl,
  })
  const groups = file("groups", host.groups ?? GROUPS)
  const nfs = file("nfs", host.nfsShares ?? [])
  const smb = file("smb", host.smbShares ?? [])
  const snap = file("snap", host.snapshotTasks ?? [])
  const service = file("service", [
    { service: "cifs", ...(host.smb ?? { enable: true, state: "RUNNING" }) },
  ])
  const dataset = file("dataset", [
    {
      id: "fast/nfs/home-assistant-config",
      quota: { parsed: host.quota === undefined ? QUOTA : host.quota },
    },
  ])
  // find is the one command that is not midclt: it lists a deep existing file.
  fs.writeFileSync(
    path.join(bin, "find"),
    host.fileAcl === null ? "#!/bin/sh\n" : `#!/bin/sh\necho '${DEEP_FILE}'\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
[ "$1" = -j ] && { job=1; shift; }
case "$1" in -*) echo "midclt: unrecognized flag $1" >&2; exit 2 ;; esac
echo "$*" >> '${log}'
case "$1" in
  user.query) cat '${users}' ;;
  pool.dataset.query) cat '${dataset}' ;;
  service.query) cat '${service}' ;;
  group.query) cat '${groups}' ;;
  filesystem.getacl) case "$2" in '${DEEP_FILE}') cat '${fileAcl}' ;; *) cat '${acl}' ;; esac ;;
  sharing.nfs.query) cat '${nfs}' ;;
  sharing.smb.query) cat '${smb}' ;;
  pool.snapshottask.query) cat '${snap}' ;;
  filesystem.setacl|filesystem.add_to_acl|service.control) [ -n "$job" ] || { echo "$1 needs -j" >&2; exit 1; }; echo '{}' ;;
  service.update|pool.dataset.update|sharing.nfs.create|sharing.smb.create|pool.snapshottask.create) echo '{}' ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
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
  const result = spawnSync(
    "ansible-playbook",
    [
      playbook,
      "-e",
      `ansible_user=captain observability_host=10.5.90.20 truenas_hac_find_become=false truenas_firstmate_user=${host.firstmateUser ?? ""}`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ANSIBLE_NOCOLOR: "1",
        ANSIBLE_HOME: path.join(dir, "ansible-home"),
        ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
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
  }
}

const writes = (calls: string[]): string[] =>
  calls.filter((call) =>
    /^(filesystem\.(setacl|add_to_acl)|pool\.dataset\.update|service\.(update|control)|sharing\..*\.create|pool\.snapshottask\.create)/.test(
      call,
    ),
  )

const body = (call: string): Record<string, any> =>
  JSON.parse(call.slice(call.indexOf("{")))

describe("home-assistant-config tasks", () => {
  it("wants a quota that holds the 73 GiB of config with headroom", () => {
    // 78511312896 bytes measured, and the migration preflight wants 25% on top.
    expect(QUOTA).toBeGreaterThanOrEqual(Math.ceil(78511312896 * 1.25))
  })

  it("raises a dataset quota that is lower than the wanted one", () => {
    const result = runPlay({ quota: 10737418240 })

    expect(result.status).toBe(0)
    const updates = writes(result.calls).filter((c) =>
      c.startsWith("pool.dataset.update"),
    )
    expect(updates).toHaveLength(1)
    expect(updates[0]).toContain("fast/nfs/home-assistant-config")
    expect(body(updates[0])).toEqual({ quota: QUOTA })
    expect(result.output).toContain("raised from 10737418240 to 161061273600")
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

    it("only reports an account the default builtin_users entry already covers", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, BUILTIN_USERS_MODIFY],
        fileAcl: [...DEFAULT_ACL, BUILTIN_USERS_MODIFY],
      })

      expect(result.status).toBe(0)
      expect(writes(result.calls).filter((c) => /^filesystem/.test(c))).toEqual(
        [],
      )
      expect(result.output).toContain(
        "dataset ACL for firstmate: root already lets it edit (GROUP 545), left as is; existing files already let it edit",
      )
      expect(result.output).toContain(
        "dataset ACL for captain: root already lets it edit (GROUP 545), left as is; existing files already let it edit",
      )
    })

    it("adds one inheritable full-control entry at the root and to existing files, and removes none", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
        fileAcl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
      })

      expect(result.status).toBe(0)
      const acls = writes(result.calls).filter((c) => /^filesystem/.test(c))
      expect(acls.map((c) => c.split(" ")[0])).toEqual([
        "filesystem.setacl",
        "filesystem.add_to_acl",
      ])
      const dacl = body(acls[0]).dacl
      expect(dacl).toHaveLength(4)
      expect(dacl[3]).toEqual({
        tag: "USER",
        id: 1001,
        type: "ALLOW",
        perms: { BASIC: "FULL_CONTROL" },
        flags: { BASIC: "INHERIT" },
      })
      expect(dacl.slice(0, 3).map((e: any) => e.tag + e.id)).toEqual([
        "owner@null",
        "group@null",
        "USER1000",
      ])
      expect(body(acls[1])).toMatchObject({
        path: "/mnt/fast/nfs/home-assistant-config",
        entries: [{ id_type: "USER", id: 1001, access: "FULL_CONTROL" }],
      })
      expect(result.output).toContain(
        "dataset ACL for firstmate: root entry added; entry added to existing files",
      )
      expect(result.output).toContain(
        "dataset ACL for captain: root already lets it edit (USER 1000), left as is; existing files already let it edit",
      )
    })

    it("adds only to the root when the dataset holds no file yet", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        fileAcl: null,
        acl: [...DEFAULT_ACL, ace("USER", 1000, "FULL_CONTROL")],
      })

      expect(result.status).toBe(0)
      expect(
        writes(result.calls)
          .filter((c) => /^filesystem/.test(c))
          .map((c) => c.split(" ")[0]),
      ).toEqual(["filesystem.setacl"])
      expect(result.output).toContain("no existing file to check")
    })

    it("adds to existing files when a deny entry applies to the account, even with a group entry that allows", () => {
      const result = runPlay({
        firstmateUser: "firstmate",
        acl: [
          ...DEFAULT_ACL,
          ace("USER", 1000, "FULL_CONTROL"),
          ace("GROUP", 545, "MODIFY"),
        ],
        fileAcl: [
          ...DEFAULT_ACL,
          ace("USER", 1000, "FULL_CONTROL"),
          ace("GROUP", 545, "MODIFY"),
          { ...ace("USER", 1001, "FULL_CONTROL"), type: "DENY" },
        ],
      })

      expect(result.status).toBe(0)
      expect(
        writes(result.calls).filter((c) =>
          c.startsWith("filesystem.add_to_acl"),
        ),
      ).toHaveLength(1)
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
