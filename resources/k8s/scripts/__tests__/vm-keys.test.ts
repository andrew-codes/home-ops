import * as terraform from "@ha/terraform"
import vmApply from "../vm-apply"
import vmPlan from "../vm-plan"

jest.mock("@ha/terraform", () => ({ plan: jest.fn(), applyPlan: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock("../plan-check", () => ({
  checkPlan: () => ({ ok: true, summary: [], problems: [] }),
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

// Intent: HOO-3, key-list edits never block the NIC-only plan and apply.
describe("vm-plan and vm-apply", () => {
  it("vm-plan plans although a key field holds a line that is not a key", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({})
    await vmPlan(api())
    expect(terraform.plan).toHaveBeenCalledTimes(1)
  })

  it("vm-apply runs although a key field holds a line that is not a key", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({})
    await vmApply(api())
    expect(terraform.applyPlan).toHaveBeenCalledTimes(1)
  })
})
