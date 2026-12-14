import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const deploy = path.join(__dirname, "..")

const tmpDirs: string[] = []

afterAll(() => {
  tmpDirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
})

type Result = { status: number | null; output: string; writes: string[] }

type Nas = {
  isosShares: Array<Record<string, unknown>>
  portals: Array<Record<string, unknown>>
  targets: Array<Record<string, unknown>>
  addresses: string[]
}

const NODE = "10.2.0.144"
const NAS = "10.5.90.74"
const PROXMOX = "10.5.10.5"

const isos = (hosts: string[], networks: string[] = []) => ({
  id: 1,
  path: "/mnt/tank/isos",
  hosts,
  networks,
})
const portal = (ip: string) => ({
  id: 1,
  listen: [{ ip, port: 3260 }],
})
const target = (id: number, authNetworks: string[]) => ({
  id,
  name: `csi-fast-k8s-pvc-${id}`,
  auth_networks: authNetworks,
})

// Runs one tasks file against a stand-in midclt that serves the given NAS state
// and logs every call that is not a query. Needs ansible-playbook.
const runPlay = (
  tasks: "isos-nfs" | "iscsi-exposure",
  nas: Nas,
  vars: Record<string, unknown>,
): Result => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-exposure-"))
  tmpDirs.push(dir)
  const bin = path.join(dir, "bin")
  fs.mkdirSync(bin)
  const log = path.join(dir, "calls.log")
  const write = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value))
  write("isos.json", nas.isosShares)
  write("portals.json", nas.portals)
  write("targets.json", nas.targets)
  write("interfaces.json", [
    {
      state: {
        aliases: nas.addresses.map((address) => ({ type: "INET", address })),
      },
    },
  ])
  fs.writeFileSync(
    path.join(bin, "midclt"),
    `#!/bin/sh
[ "$1" = call ] || exit 2
shift
case "$1" in -*) echo "midclt: unrecognized flag $1" >&2; exit 2 ;; esac
case "$1" in
  sharing.nfs.query) cat '${dir}/isos.json' ;;
  iscsi.portal.query) cat '${dir}/portals.json' ;;
  iscsi.target.query) cat '${dir}/targets.json' ;;
  interface.query) cat '${dir}/interfaces.json' ;;
  sharing.nfs.update|iscsi.target.update|iscsi.portal.update) echo "$*" >> '${log}'; echo '{}' ;;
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
    - ${path.join(deploy, "vars", "exposure.yml")}
  tasks:
    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", `${tasks}.yml`)}
`,
  )
  const result = spawnSync(
    "ansible-playbook",
    [playbook, "--extra-vars", JSON.stringify(vars)],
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

const base: Nas = {
  isosShares: [],
  portals: [portal("0.0.0.0")],
  targets: [target(4, []), target(5, [])],
  addresses: [NAS, "fe80::1"],
}

const iscsiVars = {
  observability_host: NODE,
  truenas_iscsi_portal_ip: NAS,
}

describe("isos NFS export", () => {
  const vars = { truenas_isos_nfs_hosts: [PROXMOX] }

  it("limits an open export to the Proxmox host", () => {
    const result = runPlay(
      "isos-nfs",
      { ...base, isosShares: [isos([])] },
      vars,
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([
      `sharing.nfs.update 1 {"hosts": ["${PROXMOX}"], "networks": []}`,
    ])
  })

  it("clears a network the export was open to", () => {
    const result = runPlay(
      "isos-nfs",
      { ...base, isosShares: [isos([PROXMOX], ["10.0.0.0/8"])] },
      vars,
    )

    expect(result.writes).toEqual([
      `sharing.nfs.update 1 {"hosts": ["${PROXMOX}"], "networks": []}`,
    ])
  })

  it("changes nothing when the export is already limited", () => {
    const result = runPlay(
      "isos-nfs",
      { ...base, isosShares: [isos([PROXMOX])] },
      vars,
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("already limited to")
  })

  it("leaves a missing export alone", () => {
    const result = runPlay("isos-nfs", base, vars)

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("nothing to restrict")
  })

  it("fails instead of leaving the export open when no host is given", () => {
    const result = runPlay(
      "isos-nfs",
      { ...base, isosShares: [isos([])] },
      { truenas_isos_nfs_hosts: [] },
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("truenas_isos_nfs_hosts is empty")
  })
})

describe("iSCSI exposure", () => {
  it("only reports the changes unless told to apply them", () => {
    const result = runPlay("iscsi-exposure", base, iscsiVars)

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("HELD")
    expect(result.output).toContain("2 CSI target(s) not limited")
  })

  it("limits every CSI target first and binds the portal last when applied", () => {
    const result = runPlay("iscsi-exposure", base, {
      ...iscsiVars,
      truenas_iscsi_exposure_apply: true,
    })

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([
      `iscsi.target.update 4 {"auth_networks": ["${NODE}/32"]}`,
      `iscsi.target.update 5 {"auth_networks": ["${NODE}/32"]}`,
      `iscsi.portal.update 1 {"listen": [{"ip": "${NAS}"}]}`,
    ])
  })

  it("changes nothing on a NAS that is already limited", () => {
    const result = runPlay(
      "iscsi-exposure",
      {
        ...base,
        portals: [portal(NAS)],
        targets: [target(4, [`${NODE}/32`])],
      },
      { ...iscsiVars, truenas_iscsi_exposure_apply: true },
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("Nothing held.")
  })

  it("leaves targets that are not the driver's alone", () => {
    const result = runPlay(
      "iscsi-exposure",
      {
        ...base,
        portals: [portal(NAS)],
        targets: [{ id: 9, name: "backup-lun", auth_networks: [] }],
      },
      { ...iscsiVars, truenas_iscsi_exposure_apply: true },
    )

    expect(result.writes).toEqual([])
  })

  it("refuses to bind the portal to an address the NAS does not have", () => {
    const result = runPlay("iscsi-exposure", base, {
      ...iscsiVars,
      truenas_iscsi_portal_ip: "10.9.9.9",
      truenas_iscsi_exposure_apply: true,
    })

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("is not an IPv4 address of")
  })
})
