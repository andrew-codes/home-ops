import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const deploy = path.join(__dirname, "..")
// What nft and the middleware held after storage-guard.yml ran in its lab, for
// the storage-verify tests here. storage-guard.test.ts owns the guard.
const guardTable = path.join(__dirname, "fixtures", "storage_guard_table.txt")
const guardRecord = path.join(__dirname, "fixtures", "storage_guard_table.json")
const guardScript = path.join(__dirname, "fixtures", "storage_guard_script.sh")
// Where the recorded start-up command reads the script.
const recordedScript = "/mnt/tank/health/storage-guard-3d6013b9d673.sh"
const guardStartup = path.join(
  __dirname,
  "fixtures",
  "storage_guard_startup.json",
)
const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

const NAS = "10.5.90.74"
const NODE = "10.2.0.144"
const STORAGE_NAS = "192.168.20.1"
const STORAGE_NODE = "192.168.20.2"

type Alias = { type: string; address: string; netmask: number }
type Nic = {
  id: string
  name: string
  aliases: Alias[]
  ipv4_dhcp?: boolean
  state: { link_state: string; aliases: Alias[]; active_media_subtype?: string }
}

type Nas = {
  nics: Nic[]
  pending?: boolean
  // Output of has_pending_changes in place of True or False.
  pendingRaw?: string
  portals?: Array<Record<string, unknown>>
  targets?: Array<Record<string, unknown>>
  sessions?: Array<Record<string, unknown>>
}

const alias = (address: string, netmask = 24): Alias => ({
  type: "INET",
  address,
  netmask,
})

const mgmtNic = (): Nic => ({
  id: "enp3s0f1np1",
  name: "enp3s0f1np1",
  aliases: [alias(NAS)],
  state: { link_state: "LINK_STATE_UP", aliases: [alias(NAS)] },
})

const storageNic = (aliases: Alias[] = [], link = "LINK_STATE_DOWN"): Nic => ({
  id: "enp3s0f0np0",
  name: "enp3s0f0np0",
  aliases,
  state: { link_state: link, aliases, active_media_subtype: "10Gbase-T" },
})

type Result = { status: number | null; output: string; writes: string[] }

const runPlay = (
  tasks: "storage-network" | "storage-verify",
  nas: Nas,
  vars: Record<string, unknown>,
): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-storage-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const write = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value))
  write("interfaces.json", nas.nics)
  // No test writes under /mnt, so the script and the command that reads it
  // stand in this run's own folder.
  const scriptPath = path.join(dir, "storage-guard.sh")
  fs.copyFileSync(guardScript, scriptPath)
  fs.writeFileSync(
    path.join(dir, "startup.json"),
    fs
      .readFileSync(guardStartup, "utf8")
      .replaceAll(recordedScript, scriptPath),
  )
  // The real midclt prints a boolean Python-style, not as JSON.
  fs.writeFileSync(
    path.join(dir, "pending.json"),
    nas.pendingRaw ?? ((nas.pending ?? false) ? "True" : "False"),
  )
  write("portals.json", nas.portals ?? [])
  write("targets.json", nas.targets ?? [])
  write("sessions.json", nas.sessions ?? [])
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
case "$1" in
  interface.query) cat '${dir}/interfaces.json' ;;
  interface.has_pending_changes) cat '${dir}/pending.json' ;;
  iscsi.portal.query) cat '${dir}/portals.json' ;;
  iscsi.target.query) cat '${dir}/targets.json' ;;
  iscsi.global.sessions) cat '${dir}/sessions.json' ;;
  initshutdownscript.query) cat '${dir}/startup.json' ;;
  interface.update|interface.commit|interface.checkin) echo "$*" >> '${log}'; echo '{}' ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    path.join(bin, "nft"),
    `#!/bin/sh
case "$*" in
  "list tables") echo 'table inet storage_guard' ;;
  "-j "*) cat '${guardRecord}' ;;
  *) cat '${guardTable}' ;;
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
    - ${path.join(deploy, "vars", "exposure.yml")}
    - ${path.join(deploy, "vars", "storage-network.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", `${tasks}.yml`)}
`,
  )
  const result = spawnSync(
    "ansible-playbook",
    [
      playbook,
      "--extra-vars",
      JSON.stringify({
        observability_host: NODE,
        truenas_iscsi_portal_ip: NAS,
        health_dir: path.dirname(recordedScript),
        truenas_storage_guard_script_path: scriptPath,
        // Resolved on the NAS; this machine's own /mnt plays no part.
        truenas_storage_guard_directory: "/mnt/tank/health",
        // The stand-ins need no root, and sudo would leave them off the PATH.
        ansible_become: false,
        ...vars,
      }),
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
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    writes: fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").trim().split("\n")
      : [],
  }
}

needsAnsible(describe)("storage network address", () => {
  const apply = { truenas_storage_apply: true }

  it("only reports what it would set unless told to apply", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic()] },
      {},
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain(`enp3s0f0np0: needs ${STORAGE_NAS}/29`)
    expect(result.output).toContain("HELD: set TRUENAS_STORAGE_NETWORK=apply")
  })

  it("stages, commits with a rollback timer and keeps the address, with no cable needed", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic()] },
      apply,
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([
      `interface.update enp3s0f0np0 {"ipv4_dhcp": false, "aliases": [{"type": "INET", "address": "${STORAGE_NAS}", "netmask": 29}]}`,
      'interface.commit {"rollback": true, "checkin_timeout": 60}',
      "interface.checkin",
    ])
    expect(result.output).toContain("expected until the cable is in")
  })

  it("changes nothing when the address is already there", () => {
    const result = runPlay(
      "storage-network",
      {
        nics: [
          mgmtNic(),
          storageNic([alias(STORAGE_NAS, 29)], "LINK_STATE_UP"),
        ],
      },
      apply,
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("Nothing held.")
  })

  it("does not touch the management port, even when it is named by mistake", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic()] },
      { ...apply, truenas_storage_nic: "enp3s0f1np1" },
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("is not a free storage port")
  })

  it("refuses a NIC that already holds another address", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic([alias("172.16.0.5")])] },
      apply,
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
  })

  it("refuses a NIC that does not exist", () => {
    const result = runPlay("storage-network", { nics: [mgmtNic()] }, apply)

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("is not a free storage port")
  })

  it("stops, and writes nothing, when it cannot read whether changes are staged", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic()], pendingRaw: "unavailable" },
      apply,
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain(
      "cannot tell whether network changes are staged",
    )
  })

  it("reads a lower-case true as staged changes", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic()], pendingRaw: "true" },
      apply,
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("someone staged")
    expect(result.output).not.toContain("cannot tell")
  })

  it("refuses to commit while other network changes are staged", () => {
    const result = runPlay(
      "storage-network",
      { nics: [mgmtNic(), storageNic()], pending: true },
      apply,
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("someone staged")
  })
})

needsAnsible(describe)("storage network verify", () => {
  const listen = (...ips: string[]) => ({
    id: 1,
    listen: ips.map((ip) => ({ ip, port: 3260 })),
  })
  const target = (id: number, networks: string[]) => ({
    id,
    name: `csi-fast-k8s-pvc-${id}`,
    auth_networks: networks,
  })

  const done: Nas = {
    nics: [mgmtNic(), storageNic([alias(STORAGE_NAS, 29)], "LINK_STATE_UP")],
    portals: [listen(STORAGE_NAS)],
    targets: [target(4, [`${STORAGE_NODE}/32`])],
    sessions: [
      { initiator_addr: STORAGE_NODE },
      { initiator_addr: STORAGE_NODE },
    ],
  }

  it("passes every check on the finished storage path", () => {
    const result = runPlay("storage-verify", done, {
      truenas_iscsi_path: "storage",
    })

    expect(result.status).toBe(0)
    expect(result.output).not.toContain("FAIL")
    expect(result.output).toContain("PASS - enp3s0f0np0 link is up")
    expect(result.output).toContain("10Gbase-T")
    expect(result.output).toContain("2 of 2 do")
  })

  it("fails the link check while the cable is out, and says it needs the cable", () => {
    const result = runPlay(
      "storage-verify",
      {
        ...done,
        nics: [
          mgmtNic(),
          storageNic([alias(STORAGE_NAS, 29)], "LINK_STATE_DOWN"),
        ],
      },
      { truenas_iscsi_path: "storage" },
    )

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "FAIL - enp3s0f0np0 link is up (needs the cable",
    )
  })

  it("fails on `storage` while a session still comes from the old node address", () => {
    const result = runPlay(
      "storage-verify",
      {
        ...done,
        sessions: [{ initiator_addr: NODE }, { initiator_addr: STORAGE_NODE }],
      },
      { truenas_iscsi_path: "storage" },
    )

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "FAIL - no session comes from the old node address while the path is storage (1 do)",
    )
  })

  it("passes today's mgmt path and fails a stray storage session on it", () => {
    const mgmt: Nas = {
      nics: [mgmtNic(), storageNic()],
      portals: [listen(NAS)],
      targets: [target(4, [`${NODE}/32`])],
      sessions: [{ initiator_addr: NODE }],
    }

    const clean = runPlay("storage-verify", mgmt, {
      truenas_iscsi_path: "mgmt",
    })

    expect(clean.output).toContain("FAIL - enp3s0f0np0 has 192.168.20.1/29")
    expect(clean.output).toContain(
      "PASS - no session comes from 192.168.20.2 while the path is mgmt",
    )
  })

  it("flags a portal that still listens on 0.0.0.0", () => {
    const result = runPlay(
      "storage-verify",
      { ...done, portals: [listen("0.0.0.0")] },
      { truenas_iscsi_path: "storage" },
    )

    expect(result.status).not.toBe(0)
    expect(result.output).toContain(
      "FAIL - every portal is configured with exactly",
    )
  })

  it("says so when the sessions do not report their address", () => {
    const result = runPlay(
      "storage-verify",
      { ...done, sessions: [{ target: "iqn.x:csi-1" }] },
      { truenas_iscsi_path: "both" },
    )

    expect(result.output).toContain("do not report their address")
  })
})
