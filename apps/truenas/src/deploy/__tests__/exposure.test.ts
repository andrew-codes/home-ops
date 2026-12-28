import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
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
  sessions?: Array<Record<string, unknown>>
  // The storage NIC (enp3s0f0np0): its addresses and link state.
  storageNic?: {
    addresses: string[]
    link: "LINK_STATE_UP" | "LINK_STATE_DOWN"
  }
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

const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "truenas-exposure-"))
  tmpDirs.push(dir)
  return dir
}

// A stand-in midclt that serves the given NAS state and logs every call that is
// not a query.
const standInNas = (nas: Nas) => {
  const dir = tmpDir()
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
      name: "enp3s0f1np1",
      state: {
        link_state: "LINK_STATE_UP",
        aliases: nas.addresses.map((address) => ({ type: "INET", address })),
      },
    },
    {
      name: "enp3s0f0np0",
      state: {
        link_state: nas.storageNic?.link ?? "LINK_STATE_DOWN",
        aliases: (nas.storageNic?.addresses ?? []).map((address) => ({
          type: "INET",
          address,
        })),
      },
    },
  ])
  write("sessions.json", nas.sessions ?? [])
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
  iscsi.global.sessions) cat '${dir}/sessions.json' ;;
  sharing.nfs.update|iscsi.target.update|iscsi.portal.update) echo "$*" >> '${log}'; echo '{}' ;;
  *) echo "unexpected midclt call: $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  return {
    bin,
    writes: () =>
      fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [],
  }
}

const play = (hosts: string, setup: string, tasks: string) => `---
- hosts: ${hosts}
  gather_facts: no
  connection: local
  vars_files:
    - ${path.join(deploy, "vars", "exposure.yml")}
    - ${path.join(deploy, "vars", "storage-network.yml")}
${setup}    - ansible.builtin.import_tasks: ${path.join(deploy, "tasks", `${tasks}.yml`)}
`

const ansibleEnv = (dir: string) => ({
  ...process.env,
  ANSIBLE_NOCOLOR: "1",
  ANSIBLE_HOME: path.join(dir, "ansible-home"),
  ANSIBLE_LOCAL_TEMP: path.join(dir, "tmp"),
})

// Runs one tasks file against a stand-in NAS. Needs ansible-playbook.
const runPlay = (
  tasks: "isos-nfs" | "iscsi-exposure",
  nas: Nas,
  vars: Record<string, unknown>,
): Result => {
  const dir = tmpDir()
  const { bin, writes } = standInNas(nas)
  const playbook = path.join(dir, "play.yml")
  fs.writeFileSync(playbook, play("localhost", "  tasks:\n", tasks))
  const result = spawnSync(
    "ansible-playbook",
    [playbook, "--extra-vars", JSON.stringify(vars)],
    {
      encoding: "utf8",
      env: { ...ansibleEnv(dir), PATH: `${bin}:${process.env.PATH}` },
    },
  )
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    writes: writes(),
  }
}

// Runs the iSCSI tasks once per case in a single play, one inventory host and
// stand-in NAS each, because a process per case would take minutes.
const runIscsiCases = (
  cases: Record<string, { nas: Nas; vars: Record<string, unknown> }>,
): Record<string, Omit<Result, "output">> => {
  const dir = tmpDir()
  const nases = Object.entries(cases).map(([name, { nas, vars }], index) => {
    const host = `case${index}`
    const varsFile = path.join(dir, `${host}.json`)
    fs.writeFileSync(varsFile, JSON.stringify(vars))
    return { name, host, varsFile, ...standInNas(nas) }
  })
  const inventory = path.join(dir, "inventory.json")
  fs.writeFileSync(
    inventory,
    JSON.stringify({
      all: {
        hosts: Object.fromEntries(
          nases.map(({ host, varsFile, bin }) => [
            host,
            { case_vars: varsFile, case_bin: bin },
          ]),
        ),
      },
    }),
  )
  const playbook = path.join(dir, "play.yml")
  // include_vars, because an inventory variable does not override vars_files.
  fs.writeFileSync(
    playbook,
    play(
      "all",
      `  environment:
    PATH: "{{ case_bin }}:${process.env.PATH}"
  tasks:
    - ansible.builtin.include_vars: "{{ case_vars }}"
`,
      "iscsi-exposure",
    ),
  )
  const { stdout, stderr } = spawnSync(
    "ansible-playbook",
    [playbook, "--inventory", inventory],
    {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...ansibleEnv(dir),
        ANSIBLE_FORKS: String(os.availableParallelism()),
        ANSIBLE_PIPELINING: "1",
        ANSIBLE_PYTHON_INTERPRETER: "auto_silent",
      },
    },
  )
  return Object.fromEntries(
    nases.map(({ name, host, writes }) => {
      const recap = stdout.match(
        new RegExp(`^${host} .*unreachable=0 +failed=([01]) `, "m"),
      )
      if (!recap) throw new Error(`No result for ${name}: ${stderr}`)
      return [name, { status: Number(recap[1]), writes: writes() }]
    }),
  )
}

const base: Nas = {
  isosShares: [],
  portals: [portal("0.0.0.0")],
  targets: [target(4, []), target(5, [])],
  addresses: [NAS, "fe80::1"],
}

const iscsiHosts = {
  observability_host: NODE,
  truenas_iscsi_portal_ip: NAS,
}
const iscsiVars = { ...iscsiHosts, truenas_iscsi_path: "mgmt" }

needsAnsible(describe)("isos NFS export", () => {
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

needsAnsible(describe)("iSCSI exposure", () => {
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

needsAnsible(describe)("iSCSI exposure on the storage path", () => {
  const STORAGE_NAS = "192.168.20.1"
  const STORAGE_NODE = "192.168.20.2"
  const ready: Nas = {
    ...base,
    portals: [portal(NAS)],
    targets: [target(4, [`${NODE}/32`]), target(5, [`${NODE}/32`])],
    addresses: [NAS],
    storageNic: { addresses: [STORAGE_NAS], link: "LINK_STATE_UP" },
  }
  const withStorage = { ...iscsiVars, truenas_links_cabled: true }

  it("adds the storage address next to the old one on `both`, targets first", () => {
    const result = runPlay(
      "iscsi-exposure",
      { ...ready, addresses: [NAS, STORAGE_NAS] },
      {
        ...withStorage,
        truenas_iscsi_path: "both",
        truenas_iscsi_exposure_apply: true,
      },
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([
      `iscsi.target.update 4 {"auth_networks": ["${NODE}/32", "${STORAGE_NODE}/32"]}`,
      `iscsi.target.update 5 {"auth_networks": ["${NODE}/32", "${STORAGE_NODE}/32"]}`,
      `iscsi.portal.update 1 {"listen": [{"ip": "${NAS}"}, {"ip": "${STORAGE_NAS}"}]}`,
    ])
  })

  it("only reports the storage path while the cables are not confirmed", () => {
    const result = runPlay(
      "iscsi-exposure",
      { ...ready, addresses: [NAS, STORAGE_NAS] },
      { ...iscsiVars, truenas_iscsi_path: "both" },
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("PAUSED")
    expect(result.output).toContain("STORAGE_LINKS_CABLED is not confirmed")
  })

  it("refuses to apply the storage path without the cable confirmed", () => {
    const result = runPlay(
      "iscsi-exposure",
      { ...ready, addresses: [NAS, STORAGE_NAS] },
      {
        ...iscsiVars,
        truenas_iscsi_path: "both",
        truenas_iscsi_exposure_apply: true,
      },
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("needs STORAGE_LINKS_CABLED=confirmed")
  })

  it("refuses to apply the storage path when the link is down, even with the cable confirmed", () => {
    const result = runPlay(
      "iscsi-exposure",
      {
        ...ready,
        addresses: [NAS, STORAGE_NAS],
        storageNic: { addresses: [STORAGE_NAS], link: "LINK_STATE_DOWN" },
      },
      {
        ...withStorage,
        truenas_iscsi_path: "both",
        truenas_iscsi_exposure_apply: true,
      },
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("link up:")
  })

  it("refuses an address the NAS does not have yet", () => {
    const result = runPlay(
      "iscsi-exposure",
      { ...ready, storageNic: { addresses: [], link: "LINK_STATE_UP" } },
      {
        ...withStorage,
        truenas_iscsi_path: "both",
        truenas_iscsi_exposure_apply: true,
      },
    )

    expect(result.status).not.toBe(0)
    expect(result.writes).toEqual([])
    expect(result.output).toContain("TRUENAS_STORAGE_NETWORK=apply")
  })

  it("changes nothing when `both` is already in place", () => {
    const result = runPlay(
      "iscsi-exposure",
      {
        ...ready,
        addresses: [NAS, STORAGE_NAS],
        portals: [
          {
            id: 1,
            listen: [
              { ip: NAS, port: 3260 },
              { ip: STORAGE_NAS, port: 3260 },
            ],
          },
        ],
        targets: [target(4, [`${NODE}/32`, `${STORAGE_NODE}/32`])],
      },
      {
        ...withStorage,
        truenas_iscsi_path: "both",
        truenas_iscsi_exposure_apply: true,
      },
    )

    expect(result.status).toBe(0)
    expect(result.writes).toEqual([])
  })

  describe("removing the old path", () => {
    const both: Nas = {
      ...ready,
      addresses: [NAS, STORAGE_NAS],
      portals: [
        {
          id: 1,
          listen: [
            { ip: NAS, port: 3260 },
            { ip: STORAGE_NAS, port: 3260 },
          ],
        },
      ],
      targets: [target(4, [`${NODE}/32`, `${STORAGE_NODE}/32`])],
    }
    const apply = {
      ...withStorage,
      truenas_iscsi_path: "storage",
      truenas_iscsi_exposure_apply: true,
    }

    it("leaves only the storage address once no session uses the old one", () => {
      const result = runPlay(
        "iscsi-exposure",
        { ...both, sessions: [{ initiator_addr: STORAGE_NODE }] },
        apply,
      )

      expect(result.status).toBe(0)
      expect(result.writes).toEqual([
        `iscsi.target.update 4 {"auth_networks": ["${STORAGE_NODE}/32"]}`,
        `iscsi.portal.update 1 {"listen": [{"ip": "${STORAGE_NAS}"}]}`,
      ])
    })

    it("refuses while a session still logs in from the old node address", () => {
      const result = runPlay(
        "iscsi-exposure",
        {
          ...both,
          sessions: [
            { initiator_addr: STORAGE_NODE },
            { initiator_addr: NODE },
          ],
        },
        apply,
      )

      expect(result.status).not.toBe(0)
      expect(result.writes).toEqual([])
      expect(result.output).toContain("1 session(s) still log in")
    })

    it("refuses when the sessions do not say where they come from, unless the captain checked", () => {
      const unknown = { ...both, sessions: [{ target: "iqn.x:csi-1" }] }

      const refused = runPlay("iscsi-exposure", unknown, apply)
      const checked = runPlay("iscsi-exposure", unknown, {
        ...apply,
        truenas_iscsi_sessions_checked: true,
      })

      expect(refused.status).not.toBe(0)
      expect(refused.writes).toEqual([])
      expect(refused.output).toContain("do not report their address")
      expect(checked.status).toBe(0)
      expect(checked.writes).toHaveLength(2)
    })
  })

  describe("with no path named, on a cluster that uses the storage path", () => {
    const done: Nas = {
      ...ready,
      addresses: [NAS, STORAGE_NAS],
      portals: [portal(STORAGE_NAS)],
      targets: [target(4, [`${STORAGE_NODE}/32`])],
      sessions: [{ initiator_addr: STORAGE_NODE }],
    }
    const withNewVolume = { ...done, targets: [...done.targets, target(6, [])] }
    const apply = {
      ...iscsiHosts,
      truenas_links_cabled: true,
      truenas_iscsi_exposure_apply: true,
    }

    it("has nothing to change, report or pause", () => {
      const applied = runPlay("iscsi-exposure", done, apply)
      const reported = runPlay("iscsi-exposure", done, iscsiHosts)

      expect(applied.status).toBe(0)
      expect(applied.writes).toEqual([])
      expect(reported.status).toBe(0)
      expect(reported.output).toContain("Nothing held.")
      expect(reported.output).not.toContain("PAUSED")
    })

    it("limits the target of a new volume to the storage address and nothing else", () => {
      const reported = runPlay("iscsi-exposure", withNewVolume, iscsiHosts)
      const applied = runPlay("iscsi-exposure", withNewVolume, apply)

      expect(reported.writes).toEqual([])
      expect(reported.output).toContain("1 CSI target(s) not limited")
      expect(reported.output).toContain(
        "HELD: set TRUENAS_ISCSI_EXPOSURE=apply to put them on path storage",
      )
      expect(applied.status).toBe(0)
      expect(applied.writes).toEqual([
        `iscsi.target.update 6 {"auth_networks": ["${STORAGE_NODE}/32"]}`,
      ])
    })

    it("refuses after a rollback, while the sessions use the old address", () => {
      const result = runPlay(
        "iscsi-exposure",
        {
          ...done,
          portals: [portal(NAS)],
          targets: [target(4, [`${NODE}/32`])],
          sessions: [{ initiator_addr: NODE }],
        },
        apply,
      )

      expect(result.status).not.toBe(0)
      expect(result.writes).toEqual([])
      expect(result.output).toContain("1 session(s) still log in")
    })
  })

  describe("going back to the old path", () => {
    const onStorage: Nas = {
      ...ready,
      addresses: [NAS, STORAGE_NAS],
      portals: [portal(STORAGE_NAS)],
      targets: [target(4, [`${STORAGE_NODE}/32`])],
      sessions: [{ initiator_addr: STORAGE_NODE }, { initiator_addr: NODE }],
    }
    const apply = { ...iscsiVars, truenas_iscsi_exposure_apply: true }
    const backOnMgmt = [
      `iscsi.target.update 4 {"auth_networks": ["${NODE}/32"]}`,
      `iscsi.portal.update 1 {"listen": [{"ip": "${NAS}"}]}`,
    ]

    it("refuses while a session still logs in from the storage address", () => {
      const result = runPlay("iscsi-exposure", onStorage, apply)

      expect(result.status).not.toBe(0)
      expect(result.writes).toEqual([])
      expect(result.output).toContain("1 session(s) log in from the storage")
      expect(result.output).toContain("TRUENAS_ISCSI_PATH=both")
    })

    it("leaves only the old address once no session uses the storage one", () => {
      const result = runPlay(
        "iscsi-exposure",
        { ...onStorage, sessions: [{ initiator_addr: NODE }] },
        apply,
      )

      expect(result.status).toBe(0)
      expect(result.writes).toEqual(backOnMgmt)
    })

    it("takes a check of the storage portal, not of the old one, for sessions that do not say where they come from", () => {
      const unknown = { ...onStorage, sessions: [{ target: "iqn.x:csi-1" }] }

      const oldPortalChecked = runPlay("iscsi-exposure", unknown, {
        ...apply,
        truenas_iscsi_sessions_checked: true,
      })
      const storagePortalChecked = runPlay("iscsi-exposure", unknown, {
        ...apply,
        truenas_iscsi_storage_sessions_checked: true,
      })

      expect(oldPortalChecked.status).not.toBe(0)
      expect(oldPortalChecked.writes).toEqual([])
      expect(oldPortalChecked.output).toContain("do not report their address")
      expect(storagePortalChecked.status).toBe(0)
      expect(storagePortalChecked.writes).toEqual(backOnMgmt)
    })

    it("applies with the storage link down, whatever sessions the NAS still lists", () => {
      const result = runPlay(
        "iscsi-exposure",
        {
          ...onStorage,
          storageNic: { addresses: [STORAGE_NAS], link: "LINK_STATE_DOWN" },
        },
        apply,
      )

      expect(result.status).toBe(0)
      expect(result.writes).toEqual(backOnMgmt)
    })
  })

  // The need behind the refusals: no deploy may cut the cluster off its volumes,
  // and a rollback still has to work. So an apply run is refused exactly when it
  // would close an address a live session uses, or needs a link that is down.
  it("applies a path exactly when no live session loses its address", () => {
    const keeps = {
      mgmt: [NODE],
      both: [NODE, STORAGE_NODE],
      storage: [STORAGE_NODE],
    }
    // Whether a session hides its address, and the confirmations that speak of
    // such a session. They mean nothing when every session reports one.
    const hidden = [
      { unreported: false, oldChecked: false, storageChecked: false },
      { unreported: true, oldChecked: false, storageChecked: false },
      { unreported: true, oldChecked: true, storageChecked: false },
      { unreported: true, oldChecked: false, storageChecked: true },
      { unreported: true, oldChecked: true, storageChecked: true },
    ]
    const cases = ([undefined, "mgmt", "both", "storage"] as const).flatMap(
      (named) =>
        [true, false].flatMap((linkUp) =>
          [[], [NODE], [STORAGE_NODE], [NODE, STORAGE_NODE]].flatMap((from) =>
            hidden.map((unknown) => ({ named, linkUp, from, ...unknown })),
          ),
        ),
    )

    const results = runIscsiCases(
      Object.fromEntries(
        cases.map((c) => [
          JSON.stringify(c),
          {
            // Open to any address, so an applied path shows in full as writes.
            nas: {
              ...ready,
              addresses: [NAS, STORAGE_NAS],
              storageNic: {
                addresses: [STORAGE_NAS],
                link: c.linkUp ? "LINK_STATE_UP" : "LINK_STATE_DOWN",
              },
              portals: [portal("0.0.0.0")],
              targets: [target(4, [])],
              sessions: [
                ...c.from.map((address) => ({ initiator_addr: address })),
                ...(c.unreported ? [{ target: "iqn.x:csi-1" }] : []),
              ],
            },
            vars: {
              ...iscsiHosts,
              ...(c.named ? { truenas_iscsi_path: c.named } : {}),
              truenas_links_cabled: true,
              truenas_iscsi_exposure_apply: true,
              truenas_iscsi_sessions_checked: c.oldChecked,
              truenas_iscsi_storage_sessions_checked: c.storageChecked,
            },
          },
        ]),
      ),
    )

    const expected = Object.fromEntries(
      cases.map((c) => {
        const kept = keeps[c.named ?? "storage"]
        // No session can be live on a storage link that is down.
        const live = c.linkUp ? [NODE, STORAGE_NODE] : [NODE]
        const closed = live.filter((node) => !kept.includes(node))
        const refused =
          kept.some((node) => !live.includes(node)) ||
          closed.some((node) => c.from.includes(node)) ||
          (c.unreported && closed.includes(NODE) && !c.oldChecked) ||
          (c.unreported && closed.includes(STORAGE_NODE) && !c.storageChecked)
        const networks = kept.map((node) => `"${node}/32"`).join(", ")
        const listen = kept
          .map((node) => `{"ip": "${node === NODE ? NAS : STORAGE_NAS}"}`)
          .join(", ")
        return [
          JSON.stringify(c),
          refused
            ? { status: 1, writes: [] }
            : {
                status: 0,
                writes: [
                  `iscsi.target.update 4 {"auth_networks": [${networks}]}`,
                  `iscsi.portal.update 1 {"listen": [${listen}]}`,
                ],
              },
        ]
      }),
    )
    expect(Object.keys(results)).toHaveLength(160)
    expect(results).toEqual(expected)
  }, 300_000)

  it("rejects an unknown path", () => {
    const result = runPlay("iscsi-exposure", base, {
      ...iscsiVars,
      truenas_iscsi_path: "both-ish",
    })

    expect(result.status).not.toBe(0)
    expect(result.output).toContain("use mgmt, both or storage")
  })
})
