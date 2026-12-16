import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { VM_ADDRESS } from "../plan-check"
import vmApply from "../vm-apply"
import vmPlan from "../vm-plan"

jest.mock("@ha/terraform", () => ({ plan: jest.fn(), applyPlan: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
// The state file is read from a directory of this test's own, never the clone's.
jest.mock("../vm", () => ({
  ...jest.requireActual("../vm"),
  get provisionDir() {
    return process.env.TEST_PROVISION_DIR
  },
}))

const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox"

const api = () => {
  const all: Record<string, string> = {
    "k8s/ip": "10.2.0.144",
    "unifi/ip": "10.0.0.1",
    "proxmox/host/pve": "pve.local",
    "pve-next/host": "pve-next.local",
    "proxmox/username": "root@pam",
    "proxmox/password": "pw",
    "proxmox/ssh-key/public": KEY,
    // A bad line in a key field: the NIC-only workflow does not install keys.
    "dev/ssh-key/public": "not a key",
    "proxmox/nameserver": "10.0.0.2",
    "proxmox/vm-template-id": "9000",
  }
  return { get: async (name: string) => all[name] } as any
}

/** The parts of a `terraform.tfstate` that say which guest it tracks. */
const stateOf = (type: string, name: string, id: string) =>
  JSON.stringify({
    version: 4,
    resources: [
      { mode: "managed", type, name, instances: [{ attributes: { id } }] },
    ],
  })

const vmState = stateOf(
  "proxmox_vm_qemu",
  "k8s-main-node",
  "pve-next/qemu/120144",
)

const writeState = (content: string) =>
  fs.writeFile(
    path.join(process.env.TEST_PROVISION_DIR!, "terraform.tfstate"),
    content,
  )

const planOf = (
  actions: string[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) => ({
  resource_changes: [
    { address: VM_ADDRESS, change: { actions, before, after } },
  ],
})

beforeEach(async () => {
  jest.clearAllMocks()
  process.env.TEST_PROVISION_DIR = await fs.mkdtemp(
    path.join(os.tmpdir(), "k8s-provision-"),
  )
})

afterEach(async () => {
  await fs.rm(process.env.TEST_PROVISION_DIR!, {
    recursive: true,
    force: true,
  })
})

// Intent: HOO-3, key-list edits never block the NIC-only plan and apply.
describe("vm-plan and vm-apply", () => {
  beforeEach(async () => {
    await writeState(vmState)
    ;(terraform.plan as jest.Mock).mockResolvedValue(
      planOf(
        ["update"],
        { network: [] },
        {
          network: [
            {
              id: 1,
              model: "virtio",
              bridge: "vmbr1",
              macaddr: "02:00:00:20:00:02",
            },
          ],
        },
      ),
    )
  })

  it("vm-plan plans although a key field holds a line that is not a key", async () => {
    await vmPlan(api())
    expect(terraform.plan).toHaveBeenCalledTimes(1)
  })

  it("vm-apply runs although a key field holds a line that is not a key", async () => {
    await vmApply(api())
    expect(terraform.applyPlan).toHaveBeenCalledTimes(1)
  })
})

// Intent: HOO-215, stop with a clear message unless the local state holds the running VM.
describe.each([
  ["vm-plan", vmPlan],
  ["vm-apply", vmApply],
])("%s without the state of the running VM", (_name, run) => {
  it.each([
    ["no state file", undefined, "does not exist"],
    ["an empty state file", "", "is empty"],
    ["a cut-off state file", '{"version": 4, "resou', "is not valid JSON"],
    [
      "a state that tracks nothing",
      '{"version":4,"resources":[]}',
      "tracks nothing",
    ],
    [
      "the state of the old container",
      stateOf("proxmox_lxc", "k8s-main-node", "pve/lxc/30144"),
      "tracks proxmox_lxc.k8s-main-node (pve/lxc/30144)",
    ],
    [
      "the state of another VM",
      stateOf("proxmox_vm_qemu", "k8s-main-node", "pve-next/qemu/100"),
      "tracks proxmox_vm_qemu.k8s-main-node (pve-next/qemu/100)",
    ],
  ])("stops before Terraform on %s", async (_case, content, problem) => {
    if (content !== undefined) await writeState(content)

    await expect(run(api())).rejects.toThrow(
      `src/provision/terraform.tfstate ${problem}, so it is not the state of the running VM pve-next/qemu/120144.`,
    )
    expect(terraform.plan).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})

// Intent: HOO-215, the VM as it runs today has nothing to change.
describe("vm-apply with a state written before automatic_reboot was turned off", () => {
  it("applies nothing when only that provider setting differs", async () => {
    await writeState(vmState)
    ;(terraform.plan as jest.Mock).mockResolvedValue(
      planOf(
        ["update"],
        { automatic_reboot: true, memory: 24576 },
        { automatic_reboot: false, memory: 24576 },
      ),
    )

    await vmApply(api())

    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})
