import { ensureCollection, runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import fs from "fs"
import path from "path"
import { parse } from "yaml"
import deploy from "../deploy"
import destroy from "../destroy"
import provision from "../provision"
import refresh from "../refresh"
import { terraformVars } from "../settings"
import verify from "../verify"
import { cleanSnapshotName, vmId } from "../vm"

jest.mock("@ha/ansible", () => ({
  ensureCollection: jest.fn(),
  runPlaybook: jest.fn(),
}))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.12",
  "pve-next/host": "192.0.2.11",
  "pve-next/password": "not-a-real-password",
  "windows-ci/product-key": "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
  // Disposable keys made with ssh-keygen; the private halves were discarded.
  "proxmox/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator",
  "dev/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ dev",
}

const configurationApi = (overrides: Record<string, string> = {}) =>
  ({
    get: jest.fn(async (name: string) => ({ ...values, ...overrides })[name]),
  }) as unknown as ConfigurationApi<Configuration>

// The version 4 layout of `terraform state pull` for a state that tracks Proxmox VMs.
const state = (...guests: Record<string, unknown>[]) =>
  JSON.stringify({
    version: 4,
    terraform_version: "1.15.3",
    serial: guests.length,
    lineage: "",
    outputs: {},
    resources: guests.map((guest) => ({
      mode: "managed",
      type: "proxmox_vm_qemu",
      name: "windows_ci",
      instances: [{ attributes: guest }],
    })),
    check_results: null,
  })
const ciVm = { vmid: 30400, name: "windows-ci", boot: "order=scsi0;sata0" }
const installedVm = { ...ciVm, boot: "order=scsi0" }

const planOf = (...actions: string[]) =>
  ({
    resource_changes: [
      { address: "proxmox_vm_qemu.windows_ci", change: { actions } },
    ],
  }) as any

let steps: string[]
beforeEach(() => {
  jest.resetAllMocks()
  steps = []
  jest.mocked(terraform.statePull).mockResolvedValue(state())
  jest.mocked(ensureCollection).mockImplementation((name) => {
    steps.push(`collection ${name}`)
    return name
  })
  jest
    .mocked(runPlaybook)
    .mockImplementation(async (playbook, _hosts, vars) => {
      const media =
        vars?.install_media === undefined ? "" : ` media=${vars.install_media}`
      steps.push(`${path.basename(playbook)}${media}`)
    })
  jest.mocked(terraform.plan).mockImplementation(async (vars) => {
    steps.push(`plan media=${vars.installMedia}`)
    return planOf("create")
  })
  jest.mocked(terraform.applyPlan).mockImplementation(async () => {
    steps.push("apply")
  })
})

const create = (
  overrides: Record<string, string> = {},
  options: Record<string, unknown> = { diskStorage: "tank" },
) => provision(configurationApi(overrides), undefined, options)

describe("provision", () => {
  it("installs a new VM, then takes the media and the answer disc away", async () => {
    await create()

    expect(steps).toEqual([
      "pve-prepare.yml media=true",
      "plan media=true",
      "apply",
      "press-boot-key.yml",
      "wait-install.yml",
      "plan media=false",
      "apply",
      "finish.yml",
      "pve-prepare.yml media=false",
    ])
  })

  it("does not attach the media again to an installed VM", async () => {
    jest.mocked(terraform.statePull).mockResolvedValue(state(installedVm))

    await create()

    expect(steps).toEqual([
      "pve-prepare.yml media=false",
      "plan media=false",
      "apply",
      "finish.yml",
    ])
  })

  // Without a key Windows installs unactivated and no clean snapshot can ever be saved.
  it.each([undefined, "", "  "])(
    "refuses a product key of %j before it touches anything",
    async (key) => {
      await expect(
        create({ "windows-ci/product-key": key as string }),
      ).rejects.toThrow("windows-ci/product-key")

      expect(steps).toEqual([])
      expect(terraform.statePull).not.toHaveBeenCalled()
    },
  )

  it("keeps the product key off the command line", async () => {
    await create()

    for (const [, , vars] of jest.mocked(runPlaybook).mock.calls) {
      expect(JSON.stringify(vars)).not.toContain(
        values["windows-ci/product-key"],
      )
    }
  })

  it("applies nothing when the node play refuses", async () => {
    jest.mocked(runPlaybook).mockRejectedValue(new Error("not in a cluster"))

    await expect(create()).rejects.toThrow("not in a cluster")

    expect(terraform.plan).not.toHaveBeenCalled()
  })

  it.each([[["delete"]], [["delete", "create"]]])(
    "refuses a plan that would %j the VM",
    async (actions) => {
      jest.mocked(terraform.plan).mockResolvedValue(planOf(...actions))

      await expect(create()).rejects.toThrow(
        "Nothing was applied. To rebuild the VM, run `yarn nx run resource-windows-ci:destroy` first.",
      )

      expect(terraform.applyPlan).not.toHaveBeenCalled()
    },
  )

  it("refuses a state that tracks another guest", async () => {
    jest
      .mocked(terraform.statePull)
      .mockResolvedValue(state({ vmid: 30000, name: "windows-dev" }))

    await expect(create()).rejects.toThrow("Nothing was changed")

    expect(steps).toEqual([])
  })
})

describe("destroy", () => {
  // Every plan of up to two changes over these choices. Destroy may apply a plan only
  // when each of its changes does nothing or deletes this project's own VM.
  const changes = [
    ["no-op"],
    ["delete"],
    ["create"],
    ["update"],
    ["delete", "create"],
  ].flatMap((actions) =>
    ["proxmox_vm_qemu.windows_ci", "proxmox_vm_qemu.other"].flatMap((address) =>
      [30400, 30000].flatMap((vmid) =>
        ["windows-ci", "windows-dev"].map((name) => ({
          address,
          change: { actions, before: { vmid, name } },
        })),
      ),
    ),
  )
  const plans = [
    [],
    ...changes.map((one) => [one]),
    ...changes.flatMap((one) => changes.map((two) => [one, two])),
  ]
  const harmless = ({ address, change }: (typeof changes)[number]) =>
    change.actions[0] === "no-op" ||
    (address === "proxmox_vm_qemu.windows_ci" &&
      change.actions.length === 1 &&
      change.actions[0] === "delete" &&
      change.before.vmid === 30400 &&
      change.before.name === "windows-ci")

  it(`applies only a plan that deletes nothing but this VM, over ${plans.length} plans`, async () => {
    jest.mocked(terraform.statePull).mockResolvedValue(state(ciVm))
    const wrong: unknown[] = []
    for (const resource_changes of plans) {
      jest.mocked(terraform.applyPlan).mockClear()
      jest.mocked(terraform.plan).mockResolvedValue({ resource_changes } as any)
      await destroy(configurationApi()).catch(() => {})
      const applied = jest.mocked(terraform.applyPlan).mock.calls.length > 0
      if (applied !== resource_changes.every(harmless))
        wrong.push(resource_changes)
    }

    expect(wrong).toEqual([])
  })

  it("refuses a state that tracks another guest, and removes nothing", async () => {
    jest
      .mocked(terraform.statePull)
      .mockResolvedValue(state({ vmid: 30000, name: "windows-dev" }))

    await expect(destroy(configurationApi())).rejects.toThrow(
      "Nothing was changed",
    )

    expect(steps).toEqual([])
  })

  it("only cleans up when the state holds no VM", async () => {
    await destroy(configurationApi())

    expect(steps).toEqual(["cleanup.yml"])
  })
})

describe("deploy and refresh", () => {
  it.each([
    ["deploy", deploy, false],
    ["refresh", refresh, true],
  ])(
    "%s snapshots only after Windows was set up",
    async (_name, command, fromClean) => {
      await command(configurationApi())

      expect(steps).toEqual([
        "collection ansible.windows",
        "start.yml",
        "deploy.yml",
        "snapshot.yml",
      ])
      const [start, guest] = jest.mocked(runPlaybook).mock.calls
      expect(start[2]).toMatchObject({ from_clean: fromClean })
      expect(guest[2]).toMatchObject({ update_windows: fromClean })
    },
  )

  // Every step before the snapshot: a failure in any of them saves nothing.
  it.each(["start.yml", "deploy.yml"])(
    "saves no snapshot when %s fails",
    async (failing) => {
      jest.mocked(runPlaybook).mockImplementation(async (playbook) => {
        steps.push(path.basename(playbook))
        if (path.basename(playbook) === failing) throw new Error("failed")
      })

      await expect(deploy(configurationApi())).rejects.toThrow("failed")
      await expect(refresh(configurationApi())).rejects.toThrow("failed")

      expect(steps).not.toContain("snapshot.yml")
    },
  )

  it("names snapshots so that the newest sorts last", () => {
    expect(cleanSnapshotName(new Date("2026-12-09T08:07:06.543Z"))).toBe(
      "clean-20261209080706",
    )
  })
})

describe("verify", () => {
  it("checks the node and then Windows, and changes nothing", async () => {
    await verify(configurationApi(), undefined, {})

    expect(steps).toEqual([
      "collection ansible.windows",
      "verify-node.yml",
      "verify.yml",
    ])
    expect(jest.mocked(runPlaybook).mock.calls[0][2]).toMatchObject({
      vm_id: "30400",
      cores: 4,
      cpu_units: 50,
      memory_mib: 8192,
      disk_gib: 80,
      vlan_tag: 50,
    })
    expect(terraform.plan).not.toHaveBeenCalled()
  })
})

describe("the VM's size and place", () => {
  it("is 4 vCPUs at half weight, 8 GiB, 80 GiB, VM 30400 on VLAN 50", () => {
    expect(
      terraformVars(
        {
          nodeName: "node-b",
          nodeHost: "192.0.2.12",
          pveHost: "192.0.2.11",
          pmPassword: "not-a-real-password",
        },
        "tank",
        false,
      ),
    ).toMatchObject({
      vmId: "30400",
      cores: 4,
      cpuUnits: 50,
      memoryMiB: 8192,
      diskGiB: 80,
      vlanTag: 50,
    })
  })

  it("is left out of the nightly backup", () => {
    const vars = parse(
      fs.readFileSync(
        path.join(
          __dirname,
          "../../../../apps/pve/src/deploy/vars/pve-next.yml",
        ),
        "utf8",
      ),
    )

    expect(vars.backup_exclude_vmids.split(",")).toContain(vmId)
  })
})
