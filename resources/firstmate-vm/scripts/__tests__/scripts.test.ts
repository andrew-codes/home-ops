import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { saveRebuiltHostKey } from "@ha/ssh-public-keys"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import fsSync from "fs"
import os from "os"
import path from "path"
import deploy from "../deploy"
import plan from "../plan"
import provision from "../provision"
import resizeDisk from "../resize-disk"
import { canLogin, waitForPort } from "../ssh-probe"
import infinitaryComputers from "../infinitary-computers"
import kernelLimits from "../kernel-limits"
import verify from "../verify"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  saveRebuiltHostKey: jest.fn(),
}))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("../ssh-probe", () => ({
  canLogin: jest.fn(),
  waitForPort: jest.fn(),
}))
// pve-host.test.ts covers the login to the host.
jest.mock("../pve-host", () => ({
  withPveHost: (_api: unknown, use: (host: unknown) => unknown) =>
    use({
      host: { machine: "pve-next", address: "pve-next.local" },
      sshVars: { ansible_ssh_common_args: "-o Pinned=yes" },
    }),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const PASSWORD = "admin pa$$word"
const API_PASSWORD = "root-api-password"
const TAILSCALE_KEY = "tskey-auth-kTestNotReal-abcdef"
const SMB_PASSWORD = "nas pa$$word,with=odd#chars"
const SMB_USERNAME = "firstmate-nas"
const GRAFANA_TOKEN = "glsa_madeUpForThisTest_00000000"
const KEYRING_PASSWORD = "keyring {{ pa$$word }}"
const KEYRING_BASE64 = "a2V5cmluZyB7eyBwYSQkd29yZCB9fQ=="
const PHONE_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOeV31jB7LaKEQLOUK25oAzoFy6aOpsX9R+W+1UQrE6D"
// Disposable keys made with ssh-keygen; the private halves were discarded.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
const SECOND_KEY =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= Andrew's laptop: second"

const HOST = { machine: "pve-next", address: "pve-next.local" }
const GUEST = {
  machine: "firstmate-vm",
  address: "10.2.0.182",
  hostKey: standInHostKey("firstmate-vm"),
}

const unsafe = (...keys: string[]) =>
  keys.map((key) => ({ __ansible_unsafe: key }))
const keysVars = { admin_ssh_public_keys: unsafe(KEY) }

const values: Record<string, string> = {
  "pve-next/host": "pve-next.local",
  "pve-next/password": API_PASSWORD,
  "firstmate-vm/ip": "10.2.0.182",
  "firstmate-vm/ssh-host-key": standInHostKey("firstmate-vm"),
  "firstmate-vm/username": "dev",
  "firstmate-vm/password": PASSWORD,
  "firstmate-vm/public": `${KEY}\n`,
  "firstmate-vm/keyring-password": KEYRING_PASSWORD,
  "truenas/ip": "192.0.2.50",
  "k8s/ip": "192.0.2.20",
  "unifi/ip": "10.0.0.1",
  "proxmox/nameserver": "10.2.0.130",
  "proxmox/vm-template-id": "9000",
}

const configurationApi = (overrides: Record<string, string | null> = {}) => {
  const all = { ...values, ...overrides }
  const get = jest.fn(async (name: string) => {
    const value = all[name]
    if (value === null || value === undefined) {
      // The words `op read` has for a field the item does not hold.
      const [item, field] = name.split("/")
      throw new Error(
        `item ${name} not found: 'home-ops/${item}' does not have a field '${field}'`,
      )
    }
    return value
  })
  return {
    api: {
      get,
      getNames: () => Object.keys(all),
      set: jest.fn(),
    } as unknown as ConfigurationApi<Configuration>,
    get,
  }
}

const pathBefore = process.env.PATH
beforeAll(() => {
  process.env.PATH = `${path.join(__dirname, "fixtures", "bin")}:${pathBefore}`
})
afterAll(() => {
  process.env.PATH = pathBefore
})

// What `terraform state pull` printed for a key with no state, on Terraform 1.15.3.
const emptyKeyState = JSON.stringify({
  version: 4,
  terraform_version: "1.15.3",
  serial: 0,
  lineage: "",
  outputs: {},
  resources: [],
  check_results: null,
})

// `terraform show -json` of provider 3.0.2-rc10 for a running VM on a throwaway Proxmox VE 9 host,
// after its nameserver and memory values changed. Only the VM's plain settings are kept, without
// the nested blocks (disks, network, CPU) and without the comment of the SSH key.
const nameserverAndMemoryPlan = JSON.parse(
  fsSync.readFileSync(
    path.join(__dirname, "fixtures", "nameserver-and-memory-plan.json"),
    "utf8",
  ),
)

// The same VM's plan after its EFI disk was moved to the host's other storage, a directory
// named spare, while it ran, and its memory changed. It keeps the `efidisk` block too.
const efiDiskAndMemoryPlan = JSON.parse(
  fsSync.readFileSync(
    path.join(__dirname, "fixtures", "efi-disk-and-memory-plan.json"),
    "utf8",
  ),
)

/** That plan's `efidisk` block, on `storage`. */
const efiDisk = (storage: string) => {
  const [disk] = efiDiskAndMemoryPlan.resource_changes[0].change.after.efidisk
  return [{ ...disk, storage }]
}

/** That VM's plan with other changes: `planned` on what Terraform wants, `byHand` on what the VM has. */
const updatePlan = (
  planned: Record<string, unknown>,
  byHand: Record<string, unknown> = {},
) => {
  const [{ address, change }] = nameserverAndMemoryPlan.resource_changes
  const { nameserver, memory } = change.before
  return {
    resource_changes: [
      {
        address,
        change: {
          actions: ["update"],
          before: {
            ...change.before,
            efidisk: efiDisk("local-lvm"),
            ...byHand,
          },
          after: {
            ...change.after,
            nameserver,
            memory,
            efidisk: efiDisk("local-lvm"),
            ...planned,
          },
        },
      },
    ],
  }
}

// The state once provision has created the VM, with only what assertOwnState reads.
const vmState = JSON.stringify({
  resources: [
    {
      mode: "managed",
      type: "proxmox_vm_qemu",
      name: "firstmate",
      instances: [{ attributes: { vmid: 30100, name: "firstmate" } }],
    },
  ],
})

/** The state holds the VM, and Terraform answers every plan with this one. */
const plansForTheVm = (planned: unknown) => {
  ;(terraform.statePull as jest.Mock).mockResolvedValue(vmState)
  ;(terraform.plan as jest.Mock).mockResolvedValue(planned)
}

const calls: string[] = []

beforeEach(() => {
  calls.length = 0
  delete process.env.TAILSCALE_AUTH_KEY
  ;(runPlaybook as jest.Mock).mockReset().mockImplementation(async () => {
    calls.push("playbook")
  })
  ;(saveRebuiltHostKey as jest.Mock)
    .mockReset()
    .mockImplementation(async (machine, holder) => {
      calls.push(`save ${machine} through ${holder.machine}`)
    })
  ;(canLogin as jest.Mock).mockReset().mockResolvedValue(true)
  ;(waitForPort as jest.Mock).mockReset().mockResolvedValue(undefined)
  ;(terraform.applyPlan as jest.Mock)
    .mockReset()
    .mockImplementation(async () => {
      calls.push("apply")
    })
  // What `terraform state pull` prints when the key holds no state.
  ;(terraform.statePull as jest.Mock)
    .mockReset()
    .mockResolvedValue(emptyKeyState)
  // Terraform creates a VM that the state does not hold, and has nothing to change on one it does.
  ;(terraform.plan as jest.Mock)
    .mockReset()
    .mockImplementation(async ({ vmExists }) => {
      calls.push("plan")
      const address = "proxmox_vm_qemu.firstmate"
      return {
        resource_changes: vmExists
          ? []
          : [{ address, change: { actions: ["create"] } }],
      }
    })
})

describe("provision", () => {
  // A refused plan must leave the host as it was, so nothing runs before the plan.
  it("plans, prepares the host, applies, waits for the guest, then saves its host key", async () => {
    await provision(configurationApi().api)

    expect(calls).toEqual([
      "plan",
      "playbook",
      "apply",
      "playbook",
      "save firstmate-vm through pve-next",
    ])
  })

  it.each([["delete"], ["replace"]])(
    "refuses a plan that would %s the VM, applies nothing and leaves the host alone",
    async (kind) => {
      const actions = kind === "delete" ? ["delete"] : ["delete", "create"]
      plansForTheVm({
        resource_changes: [
          {
            address: "proxmox_vm_qemu.firstmate",
            change: { actions },
          },
        ],
      })

      await expect(provision(configurationApi().api)).rejects.toThrow(
        /proxmox_vm_qemu\.firstmate/,
      )

      expect(terraform.applyPlan).not.toHaveBeenCalled()
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // When a cloud-init value differs on the VM, or the EFI disk of a running VM is on another
  // storage, the provider drops the whole update and the apply still succeeds. provision must
  // stop instead, name what differs and send nothing.
  describe("changes the provider would drop", () => {
    const listed = (message: string) => message.match(/^ {2}- .*$/gm) ?? []
    const nothingWasSent = () => {
      expect(runPlaybook).not.toHaveBeenCalled()
      expect(terraform.applyPlan).not.toHaveBeenCalled()
    }

    it("stops on the plan a changed nameserver and memory gave on a real host, and names the nameserver", async () => {
      plansForTheVm(nameserverAndMemoryPlan)

      const error = await provision(configurationApi().api).catch((e) => e)

      expect(error.message).toMatch(/^Nothing was sent to Proxmox/)
      expect(listed(error.message)).toEqual([
        "  - nameserver (proxmox/nameserver): the VM has 1.1.1.1, provision would set 9.9.9.9",
      ])
      nothingWasSent()
    })

    it("stops on the plan a moved EFI disk and memory gave on a real host, and names the EFI disk", async () => {
      plansForTheVm(efiDiskAndMemoryPlan)

      const error = await provision(configurationApi().api).catch((e) => e)

      expect(error.message).toMatch(/^Nothing was sent to Proxmox/)
      expect(listed(error.message)).toEqual([
        "  - EFI disk: the VM has it on spare, provision would move it to local-lvm",
      ])
      expect(error.message).toContain("Move it back by hand.")
      nothingWasSent()
    })

    // The provider moves the EFI disk of a stopped VM itself and starts the VM, so that plan
    // reaches Proxmox and provision must not stop it.
    it("applies the same plan when the VM is stopped", async () => {
      const [{ address, change }] = efiDiskAndMemoryPlan.resource_changes
      const stopped = {
        resource_changes: [
          {
            address,
            change: {
              ...change,
              before: { ...change.before, vm_state: "stopped" },
            },
          },
        ],
      }
      plansForTheVm(stopped)

      await provision(configurationApi().api)

      expect(terraform.applyPlan).toHaveBeenCalledWith(
        stopped,
        expect.anything(),
        expect.anything(),
        expect.anything(),
      )
    })

    // Every combination of the four values provision sets and the EFI disk's storage, each
    // beside a change that the provider does send (memory, the key list), so none hides
    // another, on a VM in each power state the refreshed vm_state can show.
    it("stops and names exactly what the provider would drop, and applies when nothing is, in all 384 combinations", async () => {
      const different: Array<
        [
          string,
          Record<string, string | number>,
          Record<string, unknown>,
          string,
        ]
      > = [
        [
          "address",
          { ip: "10.99.0.51/8" },
          {},
          "  - address (firstmate-vm/ip): the VM has 10.99.0.50/8, provision would set 10.99.0.51/8",
        ],
        [
          "gateway",
          { gw: "10.99.0.2" },
          {},
          "  - gateway (unifi/ip): the VM has 10.99.0.1, provision would set 10.99.0.2",
        ],
        [
          "nameserver",
          { nameserver: "9.9.9.9" },
          {},
          "  - nameserver (proxmox/nameserver): the VM has 1.1.1.1, provision would set 9.9.9.9",
        ],
        [
          "username",
          { ciuser: "other" },
          {},
          "  - admin username (firstmate-vm/username): the VM has dev, provision would set other",
        ],
        [
          "EFI disk",
          {},
          { efidisk: efiDisk("spare") },
          "  - EFI disk: the VM has it on spare, provision would move it to local-lvm",
        ],
        ["memory", { memory: 2048 }, {}, ""],
        ["key list", { sshkeys: `${KEY}\n${SECOND_KEY}` }, {}, ""],
      ]
      // The VM's power state as the refresh writes it to vm_state, and whether provision must
      // refuse a moved EFI disk then: only a stopped VM lets the provider move it.
      const powerStates: Array<[string, string | null, boolean]> = [
        ["running", "running", true],
        ["stopped", "stopped", false],
        ["unknown", null, true],
      ]
      for (const [power, vmState, efiDiskRefused] of powerStates) {
        for (let bits = 0; bits < 2 ** different.length; bits++) {
          const chosen = different.filter((_, i) => bits & (1 << i))
          const { ip, gw, ...settings } = Object.assign(
            { ip: "10.99.0.50/8", gw: "10.99.0.1" },
            ...chosen.map(([, change]) => change),
          )
          ;(runPlaybook as jest.Mock).mockClear()
          ;(terraform.applyPlan as jest.Mock).mockClear()
          const planned = updatePlan(
            { ipconfig0: `ip=${ip},gw=${gw}`, ...settings },
            Object.assign(
              { vm_state: vmState },
              ...chosen.map(([, , byHand]) => byHand),
            ),
          )
          plansForTheVm(planned)

          const error = await provision(configurationApi().api).then(
            () => undefined,
            (e) => e,
          )

          const expected = chosen
            .filter(([name]) => name !== "EFI disk" || efiDiskRefused)
            .map(([, , , line]) => line)
            .filter(Boolean)
          const combination = `${chosen.map(([name]) => name).join(", ") || "nothing"} on a VM that is ${power}`
          expect({
            combination,
            ended: error ? "with an error" : "without an error",
            named: listed(error?.message ?? "").sort(),
            applied: (terraform.applyPlan as jest.Mock).mock.calls.map(
              ([applied]) => applied,
            ),
            plays: (runPlaybook as jest.Mock).mock.calls.length,
          }).toEqual({
            combination,
            ended: expected.length === 0 ? "without an error" : "with an error",
            named: expected.sort(),
            applied: expected.length === 0 ? [planned] : [],
            plays: expected.length === 0 ? 2 : 0,
          })
        }
      }
    })

    it.each([
      [
        "a search domain",
        { searchdomain: "lab.example" },
        "  - search domain (never set by this project): the VM has lab.example, provision would set none",
      ],
      [
        "an IPv6 address",
        { ipconfig0: "ip=10.99.0.50/8,gw=10.99.0.1,ip6=auto" },
        "  - ipconfig0 ip6: the VM has auto, provision would set none",
      ],
      [
        "a second address",
        { ipconfig1: "ip=192.0.2.9/24" },
        "  - ipconfig1 ip: the VM has 192.0.2.9/24, provision would set none",
      ],
    ])(
      "stops and names %s that somebody set on the VM by hand",
      async (_name, byHand, line) => {
        plansForTheVm(updatePlan({}, byHand))

        const error = await provision(configurationApi().api).catch((e) => e)

        expect(listed(error.message)).toEqual([line])
        nothingWasSent()
      },
    )

    it("creates a VM that does not exist yet", async () => {
      const [{ address, change }] = updatePlan({}).resource_changes
      ;(terraform.plan as jest.Mock).mockResolvedValue({
        resource_changes: [
          {
            address,
            change: { actions: ["create"], before: null, after: change.after },
          },
        ],
      })

      await provision(configurationApi().api)

      expect(terraform.applyPlan).toHaveBeenCalledTimes(1)
    })
  })

  it("runs the prepare playbook on pve-next with the VM's size and the admin account", async () => {
    await provision(configurationApi().api)

    const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
      .mock.calls[0]
    expect(playbook).toMatch(/src\/provision\/pve-prepare\.yml$/)
    expect(hosts).toEqual([HOST])
    expect(vars).toEqual({
      pve_node: "pve-next",
      vm_id: "30100",
      vm_name: "firstmate",
      vm_in_state: false,
      template_id: "9000",
      snippet_storage: "local",
      snippet_name: "firstmate-user.yaml",
      disk_storage: "local-lvm",
      memory_mib: 49152,
      balloon_mib: 24576,
      disk_gib: 1024,
      host_reserve_mib: 8192,
      pool_reserve_gib: 150,
      admin_username: "dev",
      keyring_credential_file: "/var/lib/firstmate-vm/keyring.smbios",
      ansible_ssh_common_args: "-o Pinned=yes",
    })
    expect(secretVars).toEqual({
      ssh_public_keys: unsafe(KEY),
      keyring_password_base64: KEYRING_BASE64,
    })
  })

  it("passes every key of the list to cloud-init, the prepare playbook and the Terraform snippet", async () => {
    const field = `${KEY}\r\n\r\n${SECOND_KEY}\n${KEY}\n`
    await provision(configurationApi({ "firstmate-vm/public": field }).api)

    const [, , , , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      ssh_public_keys: unsafe(KEY, SECOND_KEY),
      keyring_password_base64: KEYRING_BASE64,
    })
    const [, vars] = (terraform.applyPlan as jest.Mock).mock.calls[0]
    expect(vars.sshKey).toBe(`${KEY}\n${SECOND_KEY}`)
  })

  it("defines one VM with 24 cores, a 48 GiB ceiling and a 24 GiB balloon floor", async () => {
    await provision(configurationApi().api)

    const [, vars, cwd] = (terraform.applyPlan as jest.Mock).mock.calls[0]
    expect(vars).toEqual({
      pmApiUrl: "https://pve-next.local:8006/api2/json",
      pmUsername: "root@pam",
      pmPassword: API_PASSWORD,
      targetNode: "pve-next",
      vmId: "30100",
      vmName: "firstmate",
      sourceTemplateId: "9000",
      ip: "10.2.0.182/8",
      gateway: "10.0.0.1",
      nameserver: "10.2.0.130",
      adminUsername: "dev",
      sshKey: KEY,
      cores: 24,
      cpuUnits: 50,
      memoryMiB: 49152,
      balloonMiB: 24576,
      diskGiB: 1024,
      diskStorage: "local-lvm",
      snippetStorage: "local",
      startupOrder: 5,
      keyringCredentialFile: "/var/lib/firstmate-vm/keyring.smbios",
      vmExists: false,
    })
    expect(cwd).toMatch(/src\/provision$/)
  })

  it("never reads the admin password, so it cannot reach Terraform, the snippet or a command line", async () => {
    const { api, get } = configurationApi()
    await provision(api)

    expect(get).not.toHaveBeenCalledWith("firstmate-vm/password")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/truenas")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/truenas-username")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/tailscale-auth-key")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/grafana-token")
    const everything = JSON.stringify([
      (runPlaybook as jest.Mock).mock.calls,
      (terraform.applyPlan as jest.Mock).mock.calls,
      (terraform.plan as jest.Mock).mock.calls,
    ])
    expect(everything).not.toContain(PASSWORD)
    for (const call of (runPlaybook as jest.Mock).mock.calls) {
      expect(Object.keys(call[4] ?? {})).not.toContain("admin_password")
    }
  })

  it("hands the keyring password to the prepare playbook alone, so it cannot reach Terraform or a command line", async () => {
    await provision(configurationApi().api)

    const [prepare, wait] = (runPlaybook as jest.Mock).mock.calls
    const elsewhere = JSON.stringify([
      prepare.slice(0, 4),
      wait,
      (terraform.applyPlan as jest.Mock).mock.calls,
      (terraform.plan as jest.Mock).mock.calls,
      (logger.info as jest.Mock).mock.calls,
    ])
    expect(elsewhere).not.toContain(KEYRING_PASSWORD)
    expect(elsewhere).not.toContain(KEYRING_BASE64)
    expect(wait[2]).toMatchObject({
      keyring_credential_file: "/var/lib/firstmate-vm/keyring.smbios",
    })
  })

  it.each([
    ["no keyring password", { "firstmate-vm/keyring-password": null }],
    [
      "a keyring password of two lines",
      { "firstmate-vm/keyring-password": "one\ntwo" },
    ],
    ["an empty username", { "firstmate-vm/username": " " }],
    ["a reserved username", { "firstmate-vm/username": "root" }],
    ["a username with a space", { "firstmate-vm/username": "dev user" }],
    ["a bad address", { "firstmate-vm/ip": "10.2.0" }],
    ["an empty key field", { "firstmate-vm/public": " \n" }],
    ["a key that is not a key", { "firstmate-vm/public": "hello" }],
    [
      "a good key then a private key line",
      { "firstmate-vm/public": `${KEY}\n-----BEGIN OPENSSH PRIVATE KEY-----` },
    ],
    ["a missing Proxmox password", { "pve-next/password": null }],
  ])("stops before touching anything on %s", async (_name, overrides) => {
    await expect(
      provision(
        configurationApi(overrides as Record<string, string | null>).api,
      ),
    ).rejects.toThrow()

    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  describe("terraform state", () => {
    const holds = (state: unknown) =>
      (terraform.statePull as jest.Mock).mockResolvedValue(
        JSON.stringify(state),
      )

    // HOO-194: provision must stop before writing to the host when the VM exists and
    // the state does not hold it, so the play has to know which it is.
    // HOO-217: the state is the shared bucket's, read through Terraform, not a file.
    it.each([
      [
        "holds the firstmate VM",
        [{ attributes: { vmid: 30100, name: "firstmate" } }],
        true,
      ],
      ["lists the resource with no VM", [], false],
    ])(
      "tells the prepare playbook when the state %s",
      async (_name, instances, held) => {
        holds({
          resources: [
            {
              mode: "managed",
              type: "proxmox_vm_qemu",
              name: "firstmate",
              instances,
            },
          ],
        })

        await provision(configurationApi().api)

        expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
          vm_in_state: held,
        })
      },
    )

    it("tells the prepare playbook the VM is not in the state when the key holds none", async () => {
      await provision(configurationApi().api)

      expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
        vm_in_state: false,
      })
    })

    it("reads the state from the project's own folder through Terraform", async () => {
      await provision(configurationApi().api)

      const [cwd, dataDir] = (terraform.statePull as jest.Mock).mock.calls[0]
      expect(cwd).toMatch(/resources\/firstmate-vm\/src\/provision$/)
      expect(dataDir).toMatch(/resources\/firstmate-vm\/\.terraform$/)
    })

    it("refuses a state that tracks something other than the firstmate VM", async () => {
      holds({
        resources: [
          {
            mode: "managed",
            type: "proxmox_vm_qemu",
            name: "k8s_main",
            instances: [{ attributes: { vmid: 120144, name: "k8s-main" } }],
          },
        ],
      })

      await expect(provision(configurationApi().api)).rejects.toThrow(
        /not the firstmate VM/,
      )
      expect(runPlaybook).not.toHaveBeenCalled()
      expect(terraform.applyPlan).not.toHaveBeenCalled()
    })

    it("accepts a state that tracks only the firstmate VM", async () => {
      holds({
        resources: [
          {
            mode: "managed",
            type: "proxmox_vm_qemu",
            name: "firstmate",
            instances: [{ attributes: { vmid: 30100, name: "firstmate" } }],
          },
        ],
      })

      await provision(configurationApi().api)

      expect(terraform.applyPlan).toHaveBeenCalledTimes(1)
    })
  })
})

// Intent, from the request for the 1 TiB disk: a resize of the VM that exists is a run of its own.
describe("resize-disk", () => {
  it("runs only its own playbook on pve-next, with the VM and the size provision declares", async () => {
    await resizeDisk(configurationApi().api)

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/provision\/resize-disk\.yml$/)
    expect(hosts).toEqual([HOST])
    expect(vars).toEqual({
      pve_node: "pve-next",
      vm_id: "30100",
      vm_name: "firstmate",
      disk_storage: "local-lvm",
      disk_gib: 1024,
      pool_reserve_gib: 150,
      ansible_ssh_common_args: "-o Pinned=yes",
    })
    expect(terraform.plan).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})

// Intent, from the same request: provisioning declares the size of a new VM's disk and never touches the disk of
// a VM that exists. provision.tf leaves that disk out when vmExists is true, which vm.tftest.hcl covers.
describe("whether Terraform plans the system disk", () => {
  /** Terraform answers each plan with the next of these actions on the VM. */
  const plans = (state: string, answers: string[]) => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(state)
    for (const [i, actions] of answers.entries()) {
      ;(terraform.plan as jest.Mock).mockResolvedValueOnce({
        resource_changes: [
          { address: "vm", change: { actions: actions.split(" then ") } },
        ],
        file: `plan ${i + 1}`,
      })
    }
  }
  const planned = () =>
    (terraform.plan as jest.Mock).mock.calls.map(([vars]) => vars.vmExists)

  const replace = "delete then create"
  const appeared = /was there when Terraform planned/
  const held = "holds the VM"
  const empty = "is empty"

  // Each answer Terraform can give about a VM that provision.tf declares, to each plan. A second plan follows only when the first one creates a VM that the
  // state held: somebody deleted that VM in Proxmox. An answer other than create to a plan with the disk means that
  // the VM came back, or that another run created it after this one read the state.
  it.each([
    [held, ["no-op"], [true], "plan 1"],
    [held, ["update"], [true], "plan 1"],
    [held, [replace], [true], /delete or replace/],
    [held, ["create", "create"], [true, false], "plan 2"],
    [held, ["create", "no-op"], [true, false], appeared],
    [held, ["create", "update"], [true, false], appeared],
    [held, ["create", replace], [true, false], appeared],
    [empty, ["create"], [false], "plan 1"],
    [empty, ["no-op"], [false], appeared],
    [empty, ["update"], [false], appeared],
    [empty, [replace], [false], appeared],
  ])(
    "when the state %s and Terraform answers %j",
    async (state, answers, vmExists, end) => {
      plans(state === held ? vmState : emptyKeyState, answers)

      const error = await provision(configurationApi().api).catch((e) => e)

      expect(planned()).toEqual(vmExists)
      const applied = (terraform.applyPlan as jest.Mock).mock.calls.map(
        ([{ file }, vars]) => [file, vars.vmExists],
      )
      if (typeof end === "string") {
        expect(error).toBeUndefined()
        expect(applied).toEqual([[end, vmExists[vmExists.length - 1]]])
      } else {
        expect(error.message).toMatch(end)
        expect(applied).toEqual([])
        expect(runPlaybook).not.toHaveBeenCalled()
      }
    },
  )

  it("shows in plan what provision would apply", async () => {
    plans(vmState, ["update"])

    await plan(configurationApi().api)

    expect(planned()).toEqual([true])
  })

  it("shows no change of the disk in plan when another run created the VM meanwhile", async () => {
    plans(emptyKeyState, ["update"])

    await expect(plan(configurationApi().api)).rejects.toThrow(appeared)

    expect(logger.info).not.toHaveBeenCalledWith(
      expect.stringContaining("update"),
    )
  })
})

describe("plan", () => {
  it("logs each change and never applies", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({
      resource_changes: [
        {
          address: "proxmox_vm_qemu.firstmate",
          change: { actions: ["create"] },
        },
      ],
    })
    await plan(configurationApi().api)

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("proxmox_vm_qemu.firstmate create"),
    )
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  // plan must not promise an apply that provision refuses.
  it("names a cloud-init value that differs on the VM, and does not say that provision applies the plan", async () => {
    plansForTheVm(nameserverAndMemoryPlan)

    await plan(configurationApi().api)

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "nameserver (proxmox/nameserver): the VM has 1.1.1.1, provision would set 9.9.9.9",
      ),
    )
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.stringContaining("applies this plan"),
    )
  })

  it("names the EFI disk of a running VM on another storage, and does not say that provision applies the plan", async () => {
    plansForTheVm(efiDiskAndMemoryPlan)

    await plan(configurationApi().api)

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "EFI disk: the VM has it on spare, provision would move it to local-lvm",
      ),
    )
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.stringContaining("applies this plan"),
    )
  })

  it("only plans: no host preparation, no apply, no admin password", async () => {
    const { api, get } = configurationApi()
    await plan(api)

    expect(terraform.plan).toHaveBeenCalledTimes(1)
    expect(terraform.applyPlan).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/password")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/truenas")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/truenas-username")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/keyring-password")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/grafana-token")
  })
})

describe("deploy", () => {
  // The CLI-only install request excludes the full deploy and its credentials.
  it("runs only the CLI playbook without the full deploy credentials", async () => {
    const { api, get } = configurationApi({
      "firstmate-vm/password": null,
      "k8s/ip": null,
    })
    const { options } = JSON.parse(
      await fs.readFile(
        path.join(__dirname, "..", "..", "project.json"),
        "utf8",
      ),
    ).targets["deploy-op"]

    await deploy(api, undefined, options)

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, , vars, , secrets] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(playbook).toMatch(/src\/deployment\/op\.yml$/)
    expect(vars.ansible_host_key_checking).toBe("true")
    expect(vars.ansible_ssh_common_args).toMatch(
      /^-o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+\/known_hosts .* -o HostName=\S+ -o ProxyJump=none -o ProxyCommand=none /,
    )
    expect(vars.ansible_ssh_common_args).toContain(
      "-o ProxyJump=none -o ProxyCommand=none",
    )
    expect(secrets).toBeUndefined()
    expect(get.mock.calls.flat()).toEqual([
      "firstmate-vm/ip",
      "firstmate-vm/ssh-host-key",
      "firstmate-vm/username",
      "firstmate-vm/public",
    ])
  })

  it("hands the phone's key to the playbook as type and key data, without what else the field held", async () => {
    const { api, get } = configurationApi({
      "firstmate-vm/phone-unlock-key": `  ${PHONE_KEY} Shortcuts on {{ iPhone }}\n`,
    })
    await deploy(api)

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      ...keysVars,
      admin_password: PASSWORD,
      phone_unlock_key: PHONE_KEY,
    })
    expect(vars).not.toHaveProperty("phone_unlock_key")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/keyring-password")
  })

  // Intent, the task's words: "the scripted deployment puts its read-only Grafana token in the
  // Default keyring", and "never see, print or log the token".
  it("hands the Grafana token to the playbook only as a secret variable", async () => {
    await deploy(
      configurationApi({ "firstmate-vm/grafana-token": `${GRAFANA_TOKEN}\n` })
        .api,
    )

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      ...keysVars,
      admin_password: PASSWORD,
      grafana_token: GRAFANA_TOKEN,
    })
    expect(JSON.stringify(vars)).not.toContain(GRAFANA_TOKEN)
    for (const log of [logger.info, logger.warn, logger.error]) {
      expect(JSON.stringify((log as jest.Mock).mock.calls)).not.toContain(
        GRAFANA_TOKEN,
      )
    }
  })

  it.each([
    ["missing", null],
    ["blank", "  \n"],
  ])(
    "deploys without a Grafana token when the field is %s, and names the field",
    async (_name, field) => {
      await deploy(
        configurationApi({ "firstmate-vm/grafana-token": field }).api,
      )

      expect((runPlaybook as jest.Mock).mock.calls[0][4]).not.toHaveProperty(
        "grafana_token",
      )
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining("firstmate-vm/grafana-token is empty"),
      )
    },
  )

  // Intent: only a successful deploy ends with a warning when no phone key is set.
  it.each([
    { field: "missing", value: null, play: "succeeds" },
    { field: "blank", value: "  \n", play: "succeeds" },
    { field: "missing", value: null, play: "fails" },
    { field: "blank", value: "  \n", play: "fails" },
  ])(
    "waits to report a $field phone key while the play is pending and then $play",
    async ({ value, play }) => {
      const started = Promise.withResolvers<void>()
      const finished = Promise.withResolvers<void>()
      jest.mocked(runPlaybook).mockImplementationOnce(() => {
        started.resolve()
        return finished.promise
      })
      const warning = jest.mocked(logger.warn)
      const deployed = deploy(
        configurationApi({ "firstmate-vm/phone-unlock-key": value }).api,
      )
      try {
        await Promise.race([started.promise, deployed])
        expect(warning).not.toHaveBeenCalled()
      } finally {
        if (play === "fails") {
          const error = new Error("the play failed")
          finished.reject(error)
          await expect(deployed).rejects.toBe(error)
        } else {
          finished.resolve()
          await deployed
        }
      }
      if (play === "fails") {
        expect(warning).not.toHaveBeenCalled()
        return
      }

      expect(jest.mocked(runPlaybook).mock.calls[0][4]).not.toHaveProperty(
        "phone_unlock_key",
      )
      expect(warning.mock.calls).toEqual([
        [
          "No phone key is set in 1Password (firstmate-vm/phone-unlock-key is empty or missing). Deploy removed any previously deployed phone key from the guest.",
        ],
      ])
      expect(warning.mock.invocationCallOrder[0]).toBeGreaterThan(
        jest.mocked(logger.info).mock.invocationCallOrder.at(-1)!,
      )
    },
  )

  // Intent: the plan, "An empty field removes it": an unreadable one is not known to be empty.
  it.each([
    ["deploy", deploy],
    ["verify", verify],
  ])(
    "%s runs no playbook when the phone key cannot be read, so the guest keeps the key it has",
    async (_name, script) => {
      const { api, get } = configurationApi()
      const read = get.getMockImplementation()!
      get.mockImplementation(async (name: string) => {
        if (name === "firstmate-vm/phone-unlock-key") {
          throw new Error("could not read secret: connection reset by peer")
        }
        return read(name)
      })

      await expect(script(api)).rejects.toThrow(
        /firstmate-vm\/phone-unlock-key" could not be read.*could not read secret: connection reset by peer/,
      )
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // The configuration package puts the cause after its own first line.
  it("names the cause 1Password gave for an unreadable phone key", async () => {
    const { api, get } = configurationApi()
    const read = get.getMockImplementation()!
    get.mockImplementation(async (name: string) => {
      if (name === "firstmate-vm/phone-unlock-key") {
        throw new Error(
          `Configuration value not found, ${name}. Provider errors:\n[provider 0] OP_VAULT environment variable is not set.`,
        )
      }
      return read(name)
    })

    await expect(deploy(api)).rejects.toThrow(
      /OP_VAULT environment variable is not set\./,
    )
  })

  it.each([
    ["that is not a key", "hello"],
    ["that also logs the operator in", KEY],
    ["holding two keys", `${PHONE_KEY}\n${SECOND_KEY}`],
  ])("runs no playbook with a phone key %s", async (_name, field) => {
    await expect(
      deploy(configurationApi({ "firstmate-vm/phone-unlock-key": field }).api),
    ).rejects.toThrow(/firstmate-vm\/phone-unlock-key/)
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("runs the deploy playbook on the guest as the admin user, over ssh", async () => {
    await deploy(configurationApi().api)

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/deploy\.yml$/)
    expect(hosts).toEqual([GUEST])
    expect(vars).toMatchObject({
      ansible_user: "dev",
      ansible_connection: "ssh",
      ansible_port: 22,
      vm_name: "firstmate",
      admin_username: "dev",
      observability_host: "192.0.2.20",
    })
    expect(vars).not.toHaveProperty("admin_ssh_public_keys")
    expect(vars.ansible_ssh_common_args).toContain("IdentitiesOnly=yes")
    expect(vars.ansible_ssh_common_args).toContain(
      "PreferredAuthentications=publickey ",
    )
  })

  it("authorizes the whole list and offers the one key that logs in, tried on its own connection", async () => {
    ;(canLogin as jest.Mock)
      .mockReset()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)

    await deploy(
      configurationApi({ "firstmate-vm/public": `${KEY}\n${SECOND_KEY}` }).api,
    )

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars.admin_ssh_public_keys).toEqual(unsafe(KEY, SECOND_KEY))
    const probes = (canLogin as jest.Mock).mock.calls.map((call) => call[2])
    expect(probes).toHaveLength(2)
    for (const probe of probes) {
      expect(probe.match(/IdentityFile=/g)).toHaveLength(1)
    }
    expect(probes[0]).toContain("operator-1.pub")
    expect(probes[1]).toContain("operator-2.pub")
    // The deploy offers the probed key and adds its own connection socket.
    expect(vars.ansible_ssh_common_args).toMatch(
      new RegExp(
        `^${probes[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} -o ControlPath=/\\S+/ssh-cp-\\w+/m$`,
      ),
    )
  })

  it("hands the admin password to the playbook only as a secret variable", async () => {
    await deploy(configurationApi().api)

    const [, , vars, privateKey, secretVars] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(secretVars).toEqual({ ...keysVars, admin_password: PASSWORD })
    expect(privateKey).toBeUndefined()
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
  })

  // The goal this holds: the auth key reaches the play without being on a command line or
  // in a file. runPlaybook puts its vars on the command line, so the key stays out of its arguments.
  it.each([
    { ending: "works", failure: undefined },
    { ending: "fails", failure: new Error("the play failed") },
  ])(
    "hands the Tailscale auth key over only in the environment, and clears it when the play $ending",
    async ({ failure }) => {
      let given: string | undefined
      ;(runPlaybook as jest.Mock).mockImplementationOnce(async () => {
        given = process.env.TAILSCALE_AUTH_KEY
        if (failure) throw failure
      })

      const error = await deploy(
        configurationApi({ "firstmate-vm/tailscale-auth-key": TAILSCALE_KEY })
          .api,
      ).catch((e) => e)

      expect(error).toBe(failure)
      expect(given).toBe(TAILSCALE_KEY)
      expect(
        JSON.stringify((runPlaybook as jest.Mock).mock.calls),
      ).not.toContain(TAILSCALE_KEY)
      expect(process.env).not.toHaveProperty("TAILSCALE_AUTH_KEY")
    },
  )

  it.each([
    { field: "missing", value: null },
    { field: "blank", value: "  \n" },
  ])(
    "deploys without a Tailscale auth key when the field is $field, and never uses the caller's own",
    async ({ value }) => {
      process.env.TAILSCALE_AUTH_KEY = "tskey-auth-kFromTheShell-abcdef"
      let given: string | undefined
      ;(runPlaybook as jest.Mock).mockImplementationOnce(async () => {
        given = process.env.TAILSCALE_AUTH_KEY
      })

      await deploy(
        configurationApi({ "firstmate-vm/tailscale-auth-key": value }).api,
      )

      expect(given).toBe("")
    },
  )

  it("hands the TrueNAS login to the playbook only as secret variables", async () => {
    await deploy(
      configurationApi({
        "firstmate-vm/truenas-username": SMB_USERNAME,
        "firstmate-vm/truenas": SMB_PASSWORD,
      }).api,
    )

    const [, , vars, privateKey, secretVars] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(secretVars).toEqual({
      ...keysVars,
      admin_password: PASSWORD,
      truenas_smb_username: SMB_USERNAME,
      truenas_smb_password: SMB_PASSWORD,
    })
    expect(vars).toMatchObject({ truenas_ip: "192.0.2.50" })
    expect(privateKey).toBeUndefined()
    expect(JSON.stringify(vars)).not.toContain(SMB_PASSWORD)
    expect(JSON.stringify(vars)).not.toContain(SMB_USERNAME)
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain(
      SMB_PASSWORD,
    )
  })

  // Keep the phone key set here so only the share login can warn.
  it("deploys without a TrueNAS login, for a guest that already holds its credentials file", async () => {
    await deploy(
      configurationApi({ "firstmate-vm/phone-unlock-key": PHONE_KEY }).api,
    )

    expect((runPlaybook as jest.Mock).mock.calls[0][4]).toEqual({
      ...keysVars,
      admin_password: PASSWORD,
      phone_unlock_key: PHONE_KEY,
    })
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it.each([
    ["firstmate-vm/truenas-username", { "firstmate-vm/truenas": SMB_PASSWORD }],
    ["firstmate-vm/truenas", { "firstmate-vm/truenas-username": SMB_USERNAME }],
  ])(
    "sends neither half of a login that is only half there, and names %s, without a value",
    async (missing, half) => {
      await deploy(
        configurationApi({
          "firstmate-vm/phone-unlock-key": PHONE_KEY,
          ...half,
        }).api,
      )

      expect((runPlaybook as jest.Mock).mock.calls[0][4]).toEqual({
        ...keysVars,
        admin_password: PASSWORD,
        phone_unlock_key: PHONE_KEY,
      })
      expect(logger.warn).toHaveBeenCalledTimes(1)
      const [message] = (logger.warn as jest.Mock).mock.calls[0]
      expect(message).toMatch(new RegExp(`^${missing} is empty`))
      expect(message).not.toContain(SMB_PASSWORD)
      expect(message).not.toContain(SMB_USERNAME)
    },
  )

  it("stops, naming truenas/ip and not the VM's address, when the TrueNAS address is missing or malformed", async () => {
    await expect(
      deploy(configurationApi({ "truenas/ip": "not-an-ip" }).api),
    ).rejects.toThrow(/"truenas\/ip" must be an IPv4/)
    await expect(
      deploy(configurationApi({ "truenas/ip": null }).api),
    ).rejects.toThrow(/truenas\/ip/)
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("stops, naming k8s/ip, when the address the nightly update reports to is missing or malformed", async () => {
    for (const address of ["not-an-ip", null]) {
      await expect(
        deploy(configurationApi({ "k8s/ip": address }).api),
      ).rejects.toThrow(/k8s\/ip/)
    }
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("leaves the devtools gate to the vars file unless asked", async () => {
    await deploy(configurationApi().api)
    expect((runPlaybook as jest.Mock).mock.calls[0][2]).not.toHaveProperty(
      "devtools_enabled",
    )

    await deploy(configurationApi().api, undefined, { devtools: "true" })
    expect((runPlaybook as jest.Mock).mock.calls[1][2]).toMatchObject({
      devtools_enabled: true,
    })

    await deploy(configurationApi().api, undefined, { devtools: "false" })
    expect((runPlaybook as jest.Mock).mock.calls[2][2]).toMatchObject({
      devtools_enabled: false,
    })
  })

  it("waits for SSH when the guest does not accept the key yet", async () => {
    ;(canLogin as jest.Mock)
      .mockReset()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)

    await deploy(configurationApi().api)

    expect(waitForPort).toHaveBeenCalledWith(
      "10.2.0.182",
      22,
      expect.any(Number),
      expect.stringContaining("provision"),
    )
    expect(runPlaybook).toHaveBeenCalledTimes(1)
  })

  it("stops with a clear message when the guest rejects the key", async () => {
    ;(canLogin as jest.Mock).mockReset().mockResolvedValue(false)

    await expect(deploy(configurationApi().api)).rejects.toThrow(
      /rejects every key in firstmate-vm\/public/,
    )
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("stops when the password is missing, before it connects", async () => {
    await expect(
      deploy(configurationApi({ "firstmate-vm/password": " " }).api),
    ).rejects.toThrow(/firstmate-vm\/password/)
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("does not echo the password in an error", async () => {
    ;(canLogin as jest.Mock).mockReset().mockResolvedValue(false)

    const error = await deploy(configurationApi().api).catch((e) => e)
    expect(String(error.message)).not.toContain(PASSWORD)
  })
})

describe("verify", () => {
  it("runs the verify playbook without reading the password", async () => {
    const { api, get } = configurationApi()
    await verify(api)

    const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
      .mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/verify\.yml$/)
    expect(hosts).toEqual([GUEST])
    expect(secretVars).toEqual(keysVars)
    expect(vars).toMatchObject({ observability_host: "192.0.2.20" })
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/password")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/truenas")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/truenas-username")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/keyring-password")
    expect(get).not.toHaveBeenCalledWith("firstmate-vm/grafana-token")
  })

  it("tells the playbook which phone key to look for", async () => {
    await verify(
      configurationApi({
        "firstmate-vm/phone-unlock-key": `${PHONE_KEY} iPhone`,
      }).api,
    )

    expect((runPlaybook as jest.Mock).mock.calls[0][4]).toEqual({
      ...keysVars,
      phone_unlock_key: PHONE_KEY,
    })
  })
})

describe("kernel-limits", () => {
  it("runs only its own playbook on the guest, over ssh, and reads no password or token", async () => {
    const { api, get } = configurationApi()
    await kernelLimits(api)

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
      .mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/kernel-limits\.yml$/)
    expect(hosts).toEqual([GUEST])
    expect(vars).toMatchObject({
      ansible_connection: "ssh",
      admin_username: values["firstmate-vm/username"],
    })
    expect(secretVars).toBeUndefined()
    expect(get.mock.calls.map(([name]) => name).sort()).toEqual([
      "firstmate-vm/ip",
      "firstmate-vm/public",
      "firstmate-vm/ssh-host-key",
      "firstmate-vm/username",
      "k8s/ip",
    ])
  })
})

// HOO-1002: installing the dashboard's sender touches nothing else on the guest and needs no secret.
describe("infinitary-computers", () => {
  it("runs only its own playbook on the guest, over ssh, and reads no password or token", async () => {
    const { api, get } = configurationApi()
    await infinitaryComputers(api)

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
      .mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/infinitary-computers\.yml$/)
    expect(hosts).toEqual([GUEST])
    expect(vars).toMatchObject({
      ansible_connection: "ssh",
      admin_username: values["firstmate-vm/username"],
      observability_host: values["k8s/ip"],
    })
    expect(secretVars).toBeUndefined()
    expect(get.mock.calls.map(([name]) => name).sort()).toEqual([
      "firstmate-vm/ip",
      "firstmate-vm/public",
      "firstmate-vm/ssh-host-key",
      "firstmate-vm/username",
      "k8s/ip",
    ])
  })
})

describe("scripts do not leak into the temp directory", () => {
  it("leaves no operator key file behind", async () => {
    const used: string[] = []
    ;(runPlaybook as jest.Mock).mockImplementationOnce(
      async (_playbook, _hosts, vars) => {
        // The files exist while the playbook runs; read their real paths.
        const paths = [
          ...String(vars.ansible_ssh_common_args).matchAll(
            /IdentityFile=(\S+)/g,
          ),
        ].map((match) => match[1])
        for (const path of paths) {
          await fs.access(path)
          used.push(path)
        }
      },
    )

    await deploy(configurationApi().api)

    expect(used).toHaveLength(1)
    for (const path of used) {
      await expect(fs.access(path)).rejects.toThrow()
    }
  })
})
