import { runPlaybook } from "@ha/ansible"
import { withSshPublicKeyIdentities } from "@ha/ssh-public-keys"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

import addVmDrive from "../add-vm-drive"
import deploy from "../deploy"
import deployGpu from "../deploy-gpu"
import deployMetrics from "../deploy-metrics"
import deployObservability from "../deploy-observability"
import deployStorage from "../deploy-storage"
import deployStorageGuard from "../deploy-storage-guard"
import probeStorage from "../probe-storage"
import verifyGpu from "../verify-gpu"
import verifyNodeReady from "../verify-node-ready"
import verifyStorage from "../verify-storage"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
// Only the ssh probe is replaced: operator-identity.ts runs for real, so what reaches the play
// as login variables and secret variables is what the target builds.
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  withSshPublicKeyIdentities: jest.fn(),
}))

// Intent: HOO-529 part multi-node-deploy. PVE_NODE=pve-node-2 deploys the node of the
// 1Password item pve-node-2 (fields hostname, host, password); without PVE_NODE every target
// behaves as it did for pve-next. The values are made up: the real ones never enter the repository.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto laptop"

const values: Record<string, string> = {
  "pve-next/host": "192.0.2.5",
  "pve-next/password": " next root password\n",
  "pve-next/notify-email": "backup-alerts@example.com\n",
  "pve-node-2/hostname": "node-b\n",
  "pve-node-2/host": "192.0.2.6",
  "pve-node-2/password": "\tnode two root password ",
  "pve-next/ssh-host-key": `${standInHostKey("pve-next")} root@pve-next\n`,
  "pve-node-2/ssh-host-key": `${standInHostKey("pve-node-2")} node-b\n`,
  "proxmox-ssh-key/public": `${KEY}\n`,
  "truenas/ip": "192.0.2.20",
  "pve-next-iso/share": "isos",
  "pve-next-iso/username": "iso-user",
  "pve-next-iso/password": "iso-password",
  "pbs/ip": "192.0.2.21",
  "pbs/backup-username": "backup",
  "pbs/backup-password": "backup-password",
  "pbs/fingerprint": "AA:BB",
  "nut/monitor-username": "monitor",
  "nut/monitor-password": "monitor-password",
  "k8s/ip": "192.0.2.30",
}

const pveNext = {
  machine: "pve-next",
  address: "192.0.2.5",
  hostKey: standInHostKey("pve-next"),
}
const secondNode = {
  machine: "pve-node-2",
  address: "192.0.2.6",
  hostKey: standInHostKey("pve-node-2"),
}

const configuration = (
  overrides: Record<string, string> = {},
): ConfigurationApi<Configuration> => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => {
      if (!(name in all)) throw new Error(`no value for ${name}`)
      return all[name]
    }),
    getNames: () => [...Object.keys(all), "pve-node-2/hostname"],
    set: jest.fn(),
  } as unknown as ConfigurationApi<Configuration>
}

const run = jest.mocked(runPlaybook)
const identity = jest.mocked(withSshPublicKeyIdentities)
let keyLogsIn = false
const originalEnv = process.env

beforeEach(() => {
  jest.clearAllMocks()
  // The shared jest config resets mock implementations between tests, so it is set here.
  keyLogsIn = false
  identity.mockImplementation((async (_keys, _methods, use) =>
    use(async () => ({ ansibleVars: {}, found: keyLogsIn }))) as never)
  process.env.PVE_STORAGE_NIC = "nic1"
  process.env = { ...originalEnv }
  delete process.env.PVE_NODE
})
afterAll(() => {
  process.env = originalEnv
})

const nodeTargets = [
  ["deploy", deploy],
  ["deploy-metrics", deployMetrics],
  ["deploy-observability", deployObservability],
] as const

const pveNextOnlyTargets = [
  ["deploy-gpu", deployGpu],
  ["verify-gpu", verifyGpu],
] as const

// The storage bridge targets act on pve-next or on a node of its own (pve-node-2), so the
// bridge can be added to the node that takes k8s-main. Their pve-next run is unchanged.
const storageTargets = [
  ["deploy-storage", deployStorage],
  ["probe-storage", probeStorage],
  ["verify-storage", verifyStorage],
] as const

// The host a play was pointed at, whichever way the target reaches it.
const hostsPlayed = () => run.mock.calls.map((call) => call[1])

describe.each(nodeTargets)("%s", (_name, target) => {
  beforeEach(() => {
    process.env.PVE_NODE_RESERVATION = "confirmed"
  })

  it("configures pve-next at its own address, with no node variables, without PVE_NODE", async () => {
    await target(configuration())
    const [, hosts, vars] = run.mock.calls[0]
    expect(hosts).toEqual([pveNext])
    expect(vars).not.toHaveProperty("pve_node_name")
    expect(vars).not.toHaveProperty("pve_node_profile")
  })

  it("configures pve-next with PVE_NODE=pve-next as it does without PVE_NODE", async () => {
    process.env.PVE_NODE = "pve-next"
    await target(configuration())
    expect(hostsPlayed()).toEqual([[pveNext]])
  })

  it("configures the node at the address of its item, and tells the play which machine it expects", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await target(configuration())
    const [, hosts, vars] = run.mock.calls[0]
    expect(hosts).toEqual([secondNode])
    expect(vars).toMatchObject({
      pve_node_profile: "member",
      pve_node_name: "node-b",
      pve_node_item: "pve-node-2",
    })
  })

  it.each(["pve-next", "PVE-Next"])(
    "refuses a node item whose hostname is %s, the existing node, before any play",
    async (hostname) => {
      process.env.PVE_NODE = "pve-node-2"
      await expect(
        target(configuration({ "pve-node-2/hostname": `${hostname}\n` })),
      ).rejects.toThrow(/existing node/)
      expect(run).not.toHaveBeenCalled()
    },
  )

  it.each([
    ["is blank", ""],
    ["is only spaces", "   "],
    ["names no item", "pve-node-3"],
  ])(
    "refuses a selector that %s, and plays nothing",
    async (_why, selector) => {
      process.env.PVE_NODE = selector
      await expect(target(configuration())).rejects.toThrow()
      expect(run).not.toHaveBeenCalled()
    },
  )

  it.each([
    ["a list of hosts", "192.0.2.6,192.0.2.5"],
    ["a host with a space", "192.0.2.6 192.0.2.5"],
    ["an empty host", ""],
  ])("refuses a node whose item holds %s", async (_why, host) => {
    process.env.PVE_NODE = "pve-node-2"
    await expect(
      target(configuration({ "pve-node-2/host": host })),
    ).rejects.toThrow(/host field/)
    expect(run).not.toHaveBeenCalled()
  })

  it("refuses a host name that is not one", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await expect(
      target(configuration({ "pve-node-2/hostname": "node b; reboot" })),
    ).rejects.toThrow(/not a host name/)
    expect(run).not.toHaveBeenCalled()
  })
})

// Intent: the plan keeps pve-next's operations with pve-next. A selector naming another node
// must stop these targets before they contact a host, not be ignored.
describe.each(pveNextOnlyTargets)("%s", (_name, target) => {
  it("acts on pve-next without PVE_NODE and with PVE_NODE=pve-next", async () => {
    for (const selector of [undefined, "pve-next"]) {
      run.mockClear()
      if (selector) process.env.PVE_NODE = selector
      await target(configuration())
      expect(hostsPlayed()).toEqual([[pveNext]])
    }
  })

  it.each(["pve-node-2", "", "  ", "member"])(
    "refuses PVE_NODE=%j before it reads a host or runs a play",
    async (selector) => {
      process.env.PVE_NODE = selector
      const api = configuration()
      await expect(target(api)).rejects.toThrow()
      expect(api.get).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
    },
  )
})

// Intent: the storage guard is pve-next's only. pve-node-2's storage port is not the I226-V, so the
// play refuses that node before it reads a host, and pve-next keeps its login as before.
describe("deploy-storage-guard", () => {
  it("installs on pve-next without PVE_NODE with its login as before", async () => {
    await deployStorageGuard(configuration())
    expect(hostsPlayed()).toEqual([[pveNext]])
    expect(run.mock.calls[0][2]).not.toHaveProperty("storage_guard_login")
    expect(identity).not.toHaveBeenCalled()
  })

  it("refuses pve-node-2 before it reads a host or runs a play", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await expect(deployStorageGuard(configuration())).rejects.toThrow(
      "deploy-storage-guard only configures pve-next",
    )
    expect(run).not.toHaveBeenCalled()
    expect(identity).not.toHaveBeenCalled()
  })
})

describe.each(storageTargets)("%s on a node of its own", (_name, target) => {
  it("acts on pve-next without PVE_NODE, with its saved host key pinned", async () => {
    await target(configuration())
    const [, hosts, vars, , secretVars] = run.mock.calls[0]
    expect(hosts).toEqual([pveNext])
    expect(vars).not.toHaveProperty("pve_node_name")
    expect(secretVars).toMatchObject({
      ansible_password: " next root password\n",
    })
    expect(identity.mock.calls[0][3]).toEqual({
      destination: "root@192.0.2.5",
      host: pveNext,
    })
  })

  it("acts on pve-node-2 at the address of its item, with the node's own host key pinned", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await target(configuration())
    const [, hosts, vars, , secretVars] = run.mock.calls[0]
    expect(hosts).toEqual([secondNode])
    expect(vars).toMatchObject({
      pve_node_profile: "member",
      pve_node_name: "node-b",
      pve_node_item: "pve-node-2",
      pve_storage_nic: "nic1",
    })
    expect(secretVars).toMatchObject({
      ansible_password: "\tnode two root password ",
    })
    expect(identity.mock.calls[0][3]).toEqual({
      destination: "root@192.0.2.6",
      host: secondNode,
    })
  })

  it("refuses an unknown node before it reads a host or runs a play", async () => {
    process.env.PVE_NODE = "pve-node-9"
    const api = configuration()
    await expect(target(api)).rejects.toThrow(
      "is not a node this repository reads",
    )
    expect(run).not.toHaveBeenCalled()
  })
})

describe("verify-node-ready", () => {
  it("checks pve-node-2 with the snippet k8s-main boots with", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await verifyNodeReady(configuration())
    const [, hosts, vars] = run.mock.calls[0]
    expect(hosts).toEqual([secondNode])
    expect(run.mock.calls[0][0]).toMatch(/storage-verify\.yml$/)
    expect(vars).toMatchObject({
      pve_ready_snippet: "k8s-main-user.yaml",
      pve_node_name: "node-b",
    })
  })

  it.each([undefined, "pve-next"])(
    "refuses pve-next (PVE_NODE=%j), whose readiness is verify-storage's, before any play",
    async (selector) => {
      if (selector) process.env.PVE_NODE = selector
      await expect(verifyNodeReady(configuration())).rejects.toThrow(
        "checks a node other than pve-next",
      )
      expect(run).not.toHaveBeenCalled()
    },
  )
})

// Intent: HOO-1558, "prepare the one exact command" that gives the new drive of pve-node-2 its storage.
describe("add-vm-drive", () => {
  afterEach(() => {
    delete process.env.PVE_VM_DRIVE
  })

  it.each([
    ["apply", true],
    [undefined, false],
    ["yes", false],
  ])("with PVE_VM_DRIVE=%j hands the play apply=%j", async (setting, apply) => {
    process.env.PVE_NODE = "pve-node-2"
    if (setting) process.env.PVE_VM_DRIVE = setting
    await addVmDrive(configuration())
    const [playbook, hosts, vars] = run.mock.calls[0]
    expect(playbook).toMatch(/vm-drive\.yml$/)
    expect(hosts).toEqual([secondNode])
    expect(vars).toMatchObject({
      vm_drive_apply: apply,
      pve_node_name: "node-b",
    })
  })

  // Review of HOO-1558: a setting of the storage bridge can neither stop this play nor reach it.
  it("needs nothing of the storage bridge", async () => {
    process.env.PVE_NODE = "pve-node-2"
    process.env.PVE_STORAGE_NIC = "no interface name"
    process.env.PVE_STORAGE_BRIDGE = "apply"
    await addVmDrive(configuration())
    const [, , vars] = run.mock.calls[0]
    expect(Object.keys(vars ?? {})).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^pve_(storage|links)_/)]),
    )
  })

  it.each([undefined, "pve-next"])(
    "refuses pve-next (PVE_NODE=%j) before any play",
    async (selector) => {
      if (selector) process.env.PVE_NODE = selector
      process.env.PVE_VM_DRIVE = "apply"
      await expect(addVmDrive(configuration())).rejects.toThrow(
        "acts on a node other than pve-next",
      )
      expect(run).not.toHaveBeenCalled()
    },
  )
})

describe("deploy", () => {
  beforeEach(() => {
    process.env.PVE_NODE_RESERVATION = "confirmed"
  })

  it("stops a node's deploy until its router reservation is confirmed, before any host contact", async () => {
    process.env.PVE_NODE = "pve-node-2"
    delete process.env.PVE_NODE_RESERVATION
    await expect(deploy(configuration())).rejects.toThrow(/reservation/)
    expect(identity).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it("needs no reservation for pve-next, whose address was never moved by it", async () => {
    delete process.env.PVE_NODE_RESERVATION
    await deploy(configuration())
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("logs in to pve-next with its root password exactly as saved when no key logs in", async () => {
    await deploy(configuration())
    expect(run.mock.calls[0][4]).toMatchObject({
      ansible_password: " next root password\n",
    })
  })

  it("logs in to the node with the root password of its own item, exactly as saved", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await deploy(configuration())
    const [, hosts, vars, , secretVars] = run.mock.calls[0]
    expect(hosts).toEqual([secondNode])
    expect(secretVars).toMatchObject({
      ansible_password: "\tnode two root password ",
    })
    expect(JSON.stringify(vars)).not.toContain("root password")
  })

  it("hands no password to the play once an operator key logs in", async () => {
    keyLogsIn = true
    process.env.PVE_NODE = "pve-node-2"
    await deploy(configuration())
    expect(run.mock.calls[0][4]).not.toHaveProperty("ansible_password")
  })

  it("gives pve-next the ISO and PBS credentials its storages and backup job use", async () => {
    await deploy(configuration())
    const [, , vars, , secretVars] = run.mock.calls[0]
    expect(vars).toMatchObject({
      nas_iso_share: "isos",
      pbs_host: "192.0.2.21",
    })
    expect(secretVars).toMatchObject({
      nas_iso_password: "iso-password",
      pbs_password: "backup-password",
    })
  })

  it("gives pve-next the saved failure mail address, off the command line", async () => {
    await deploy(configuration())
    const [, , vars, , secretVars] = run.mock.calls[0]
    expect(secretVars).toMatchObject({
      backup_notify_email: "backup-alerts@example.com",
    })
    expect(JSON.stringify(vars)).not.toContain("backup-alerts@example.com")
  })

  // The rule: while the address that backup failures are mailed to is missing, or is not one email
  // address, a pve-next deploy stops before it contacts a host. A deploy of another node neither
  // needs nor reads the address. Every node selection runs with every kind of saved value.
  describe("the failure mail address is checked before any host contact", () => {
    const field = "pve-next/notify-email"
    const missing = new Error(`no value for ${field}`)
    const usable = [
      "alerts@example.com",
      " alerts@example.com\n",
      "backup.alerts+pve@mail.example.com",
      "~ops_1@a-b.example",
      `alerts@${"a".repeat(63)}.example`,
      `${"a".repeat(64)}@example.com`,
      `alerts@${"a.".repeat(120)}example`,
    ]
    const unusable = [
      missing,
      "",
      " \n",
      "alerts",
      "alerts@",
      "@example.com",
      "alerts@example",
      "alerts@example..com",
      "alerts@.example.com",
      "alerts@example.com.",
      "alerts@-mail.example.com",
      "alerts@mail-.example.com",
      "alerts@exam_ple.com",
      `alerts@${"a".repeat(64)}.example`,
      `alerts@example.${"a".repeat(64)}`,
      `${"a".repeat(65)}@example.com`,
      `alerts@${"a.".repeat(120)}examples`,
      ".alerts@example.com",
      "alerts.@example.com",
      "backup..alerts@example.com",
      "-alerts@example.com",
      "$HOME@example.com",
      "alerts@example.com@example.com",
      "Alerts <alerts@example.com>",
      "one@example.com,two@example.com",
      "one@example.com, two@example.com",
      "one@example.com;two@example.com",
      "one@example.com two@example.com",
      "one@example.com\ntwo@example.com",
    ]
    const nodes = [undefined, "pve-next", "pve-node-2"]
    const cases = nodes.flatMap((node) => [
      ...usable.map((saved) => ({ node, saved, isUsable: true })),
      ...unusable.map((saved) => ({ node, saved, isUsable: false })),
    ])

    it.each(cases)(
      "PVE_NODE $node with the saved value $saved",
      async ({ node, saved, isUsable }) => {
        if (node) process.env.PVE_NODE = node
        const events: string[] = []
        const api = configuration()
        const get = jest.mocked(api.get).getMockImplementation()!
        jest.mocked(api.get).mockImplementation((async (name: string) => {
          if (name !== field) return get(name as never)
          events.push("read")
          if (saved instanceof Error) throw saved
          return saved
        }) as never)
        const logIn = identity.getMockImplementation()!
        identity.mockImplementation(((...args: Parameters<typeof logIn>) => {
          events.push("host contact")
          return logIn(...args)
        }) as never)
        run.mockImplementation((async () => {
          events.push("play")
        }) as never)

        const outcome = await deploy(api).then(
          () => "deployed",
          (error: Error) => error.message,
        )

        if (node === "pve-node-2") {
          expect([outcome, ...events]).toEqual([
            "deployed",
            "host contact",
            "play",
          ])
        } else if (isUsable) {
          expect([outcome, ...events]).toEqual([
            "deployed",
            "read",
            "host contact",
            "play",
          ])
          expect(run.mock.calls[0][4]).toMatchObject({
            backup_notify_email: String(saved).trim(),
          })
        } else {
          expect([outcome, ...events]).toEqual([
            saved === missing
              ? missing.message
              : "The notify-email field of the pve-next item is not a single email address.",
            "read",
          ])
        }
      },
    )
  })

  it("neither reads nor passes the ISO and PBS credentials or the failure mail address for a node, which skips every task that uses them", async () => {
    process.env.PVE_NODE = "pve-node-2"
    const api = configuration()
    await deploy(api)
    const asked = jest.mocked(api.get).mock.calls.map(([name]) => String(name))
    expect(asked.filter((name) => /iso|pbs|notify/.test(name))).toEqual([])
    const [, , vars, , secretVars] = run.mock.calls[0]
    expect(
      Object.keys(vars as object).filter((key) => /iso|pbs|notify/.test(key)),
    ).toEqual([])
    expect(
      Object.keys(secretVars as object).filter((key) =>
        /iso|pbs|notify/.test(key),
      ),
    ).toEqual([])
    expect(vars).toMatchObject({ nut_monitor_username: "monitor" })
    expect(secretVars).toMatchObject({
      nut_monitor_password: "monitor-password",
    })
  })
})
