import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import fs from "fs"
import path from "path"
import { parse } from "yaml"
import destroy from "../destroy"
import { kubeconfigPath } from "../paths"
import provision from "../provision"
import { vmId } from "../vm"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
// The real kubeconfig path is in resources/k8s: a test run must never remove the
// operator's own file.
jest.mock("../paths", () => {
  const os = jest.requireActual("os")
  const fsActual = jest.requireActual("fs")
  const pathActual = jest.requireActual("path")
  const dir = fsActual.mkdtempSync(pathActual.join(os.tmpdir(), "k8s-ci-"))
  return {
    provisionDir: pathActual.join(dir, "provision"),
    deploymentDir: pathActual.join(dir, "deployment"),
    terraformDataDir: pathActual.join(dir, ".terraform"),
    kubeconfigPath: pathActual.join(dir, "config"),
  }
})

const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.12",
  "pve-node-2/ssh-host-key": standInHostKey("pve-node-2"),
  "pve-next/host": "192.0.2.11",
  "pve-next/password": "not-a-real-password",
  // Disposable keys made with ssh-keygen; the private halves were discarded.
  "proxmox/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator",
  "dev/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ dev",
}

// What the plays on the second node are given: the node with its saved host key.
const node = {
  machine: "pve-node-2",
  address: "192.0.2.12",
  hostKey: standInHostKey("pve-node-2"),
}

const configurationApi = (overrides: Record<string, string> = {}) =>
  ({
    get: jest.fn(async (name: string) => ({ ...values, ...overrides })[name]),
  }) as unknown as ConfigurationApi<Configuration>

// `terraform state pull` for a key with no state, on Terraform 1.15.3, and the
// version 4 layout of a state that tracks a Proxmox VM.
const state = (...guests: { vmid: number; name: string }[]) =>
  JSON.stringify({
    version: 4,
    terraform_version: "1.15.3",
    serial: guests.length,
    lineage: "",
    outputs: {},
    resources: guests.map((guest) => ({
      mode: "managed",
      type: "proxmox_vm_qemu",
      name: "k8s_ci",
      instances: [{ attributes: guest }],
    })),
    check_results: null,
  })
const ciVm = { vmid: 30200, name: "k8s-ci" }

const planOf = (...actions: string[]) =>
  ({
    resource_changes: [
      { address: "proxmox_vm_qemu.k8s_ci", change: { actions } },
    ],
  }) as any

let steps: string[]
beforeEach(() => {
  jest.resetAllMocks()
  steps = []
  jest.mocked(terraform.statePull).mockResolvedValue(state())
  jest.mocked(runPlaybook).mockImplementation(async (playbook, hosts) => {
    steps.push(`${path.basename(playbook)} on ${JSON.stringify(hosts)}`)
  })
  jest.mocked(terraform.plan).mockImplementation(async () => {
    steps.push("plan")
    return planOf("create")
  })
  jest.mocked(terraform.applyPlan).mockImplementation(async () => {
    steps.push("apply")
  })
})

const run = (options: Record<string, unknown> = { diskStorage: "tank-vm" }) =>
  provision(configurationApi(), undefined, options)

describe("provision", () => {
  it("prepares the new node, then plans, applies and waits for the guest", async () => {
    await run()

    expect(steps).toEqual([
      `pve-prepare.yml on ${JSON.stringify([node])}`,
      "plan",
      "apply",
      `provision.yml on ${JSON.stringify([node])}`,
    ])
  })

  // The sizes are the approved plan's; the network values are shared with apps/unifi.
  it("asks Terraform for the CI VM on the new node, through the cluster's API", async () => {
    await run()

    expect(jest.mocked(terraform.plan).mock.calls[0][0]).toMatchObject({
      pmApiUrl: "https://192.0.2.11:8006/api2/json",
      targetNode: "node-b",
      vmId: "30200",
      vmName: "k8s-ci",
      sourceTemplateId: "30201",
      diskStorage: "tank-vm",
      cores: 12,
      cpuUnits: 50,
      memoryMiB: 24576,
      diskGiB: 100,
      vlanTag: 50,
      ip: "192.168.50.10/24",
      gateway: "192.168.50.1",
      nameserver: "1.1.1.1 8.8.8.8",
    })
  })

  // The state is read from its backend before this; nothing there or on Proxmox is written.
  it("plans and applies nothing when the node is refused, such as before the cluster join", async () => {
    jest.mocked(runPlaybook).mockRejectedValue(new Error("Nothing was changed"))

    await expect(run()).rejects.toThrow("Nothing was changed")

    expect(terraform.plan).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  it("applies nothing when the plan would replace the VM", async () => {
    jest.mocked(terraform.statePull).mockResolvedValue(state(ciVm))
    jest.mocked(terraform.plan).mockResolvedValue(planOf("delete", "create"))

    await expect(run()).rejects.toThrow("would delete or replace")

    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  // apps/pve logs in with the field as saved, spaces included.
  it("hands Terraform the saved Proxmox password unchanged", async () => {
    await provision(
      configurationApi({ "pve-next/password": " spaced password " }),
      undefined,
      { diskStorage: "tank-vm" },
    )

    expect(jest.mocked(terraform.plan).mock.calls[0][0]).toMatchObject({
      pmPassword: " spaced password ",
    })
  })

  it("stops before anything without a disk storage", async () => {
    await expect(run({})).rejects.toThrow("--diskStorage=<storage>")

    expect(terraform.statePull).not.toHaveBeenCalled()
    expect(steps).toEqual([])
  })

  it("stops when the new node's hostname is the existing node's", async () => {
    await expect(
      provision(
        configurationApi({ "pve-node-2/hostname": "pve-next" }),
        undefined,
        { diskStorage: "tank-vm" },
      ),
    ).rejects.toThrow("pve-node-2")

    expect(steps).toEqual([])
  })
})

describe("destroy", () => {
  beforeEach(() => {
    fs.writeFileSync(kubeconfigPath, "kubeconfig")
    jest.mocked(terraform.statePull).mockResolvedValue(state(ciVm))
  })

  // What `terraform plan -destroy` reports: `before` is the guest as refreshed.
  const removal = (
    address: string,
    before: { vmid: number; name: string },
  ) => ({
    address,
    change: { actions: ["delete"], before },
  })
  const destroyPlan = (...changes: ReturnType<typeof removal>[]) => {
    const plan = { file: "destroy-plan", resource_changes: changes }
    jest.mocked(terraform.plan).mockResolvedValue(plan)
    return plan
  }
  const own = removal("proxmox_vm_qemu.k8s_ci", ciVm)

  it("applies the checked destroy plan and removes the kubeconfig", async () => {
    const plan = destroyPlan(own)

    await destroy(configurationApi())

    expect(jest.mocked(terraform.plan).mock.calls[0][3]).toEqual({
      destroy: true,
    })
    expect(jest.mocked(terraform.applyPlan).mock.calls[0][0]).toBe(plan)
    expect(fs.existsSync(kubeconfigPath)).toBe(false)
  })

  it.each([
    [
      "another guest now holds the VM's id",
      [removal("proxmox_vm_qemu.k8s_ci", { vmid: 30200, name: "other" })],
    ],
    [
      "it would also delete another resource",
      [own, removal("proxmox_vm_qemu.other", { vmid: 30100, name: "other" })],
    ],
  ])("destroys nothing when %s", async (_case, changes) => {
    destroyPlan(...changes)

    await expect(destroy(configurationApi())).rejects.toThrow(
      "Nothing was destroyed",
    )

    expect(terraform.applyPlan).not.toHaveBeenCalled()
    expect(fs.existsSync(kubeconfigPath)).toBe(true)
  })

  it("plans nothing when the state tracks another guest", async () => {
    jest
      .mocked(terraform.statePull)
      .mockResolvedValue(state(ciVm, { vmid: 30100, name: "firstmate" }))

    await expect(destroy(configurationApi())).rejects.toThrow(
      "Nothing was changed",
    )

    expect(terraform.plan).not.toHaveBeenCalled()
    expect(fs.existsSync(kubeconfigPath)).toBe(true)
  })

  it("plans nothing when there is no VM", async () => {
    jest.mocked(terraform.statePull).mockResolvedValue(state())

    await destroy(configurationApi())

    expect(terraform.plan).not.toHaveBeenCalled()
  })
})

describe("nightly backup", () => {
  it("leaves the CI VM out of the job apps/pve keeps", () => {
    const pve = parse(
      fs.readFileSync(
        path.join(
          __dirname,
          "../../../../apps/pve/src/deploy/vars/pve-next.yml",
        ),
        "utf8",
      ),
    )

    expect(pve.backup_exclude_vmids.split(",")).toContain(vmId)
  })
})
