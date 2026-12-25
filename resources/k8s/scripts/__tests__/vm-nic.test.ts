import * as terraform from "@ha/terraform"
import { VM_ADDRESS } from "../plan-check"
import vmApply from "../vm-apply"
import vmPlan from "../vm-plan"

jest.mock("@ha/terraform", () => ({
  statePull: jest.fn(),
  plan: jest.fn(),
  applyPlan: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox"

const api = () => {
  const all: Record<string, string> = {
    "k8s/ip": "10.2.0.144",
    "unifi/ip": "10.0.0.1",
    "proxmox/host/pve": "pve.local",
    "pve-next/host": "pve-next.local",
    "pve-node-2/host": "pve-node-2.local",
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

/** The parts of `terraform state pull` that say which guest the state tracks. */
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

const holdsState = (json: string) =>
  (terraform.statePull as jest.Mock).mockResolvedValue(json)

const planOf = (
  actions: string[],
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) => ({
  resource_changes: [
    { address: VM_ADDRESS, change: { actions, before, after } },
  ],
})

beforeEach(() => {
  jest.clearAllMocks()
})

// Intent: HOO-3, key-list edits never block the NIC-only plan and apply.
describe("vm-plan and vm-apply", () => {
  beforeEach(async () => {
    holdsState(vmState)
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

// Intent: HOO-215, stop with a clear message unless the state holds the running VM.
describe.each([
  ["vm-plan", vmPlan],
  ["vm-apply", vmApply],
])("%s without the state of the running VM", (_name, run) => {
  it.each([
    // What `terraform state pull` printed for a key with no state: nothing on older
    // Terraform, a state with no resources on 1.15.3.
    ["no state (older Terraform)", "", "nothing"],
    [
      "no state (Terraform 1.15.3)",
      JSON.stringify({
        version: 4,
        serial: 0,
        lineage: "",
        outputs: {},
        resources: [],
      }),
      "nothing",
    ],
    ["a state that tracks nothing", '{"version":4,"resources":[]}', "nothing"],
    [
      "the state of the old container",
      stateOf("proxmox_lxc", "k8s-main-node", "pve/lxc/30144"),
      "proxmox_lxc.k8s-main-node (pve/lxc/30144)",
    ],
    [
      "the state of another VM",
      stateOf("proxmox_vm_qemu", "k8s-main-node", "pve-next/qemu/100"),
      "proxmox_vm_qemu.k8s-main-node (pve-next/qemu/100)",
    ],
  ])("stops before planning on %s", async (_case, state, holds) => {
    holdsState(state)

    await expect(run(api())).rejects.toThrow(
      `The Terraform state does not hold the running VM pve-node-2/qemu/120144: it holds ${holds}.`,
    )
    expect(terraform.plan).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})

// Intent: HOO-215, the VM as it runs today has nothing to change.
describe("vm-apply with a state written before automatic_reboot was turned off", () => {
  it("applies nothing when only that provider setting differs", async () => {
    holdsState(vmState)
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
