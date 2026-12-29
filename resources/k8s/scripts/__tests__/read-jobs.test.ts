import { runPlaybook } from "@ha/ansible"
import * as terraform from "@ha/terraform"
import type { TerraformPlan } from "@ha/terraform"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import iscsiThroughput from "../iscsi-throughput"
import iscsiVerify from "../iscsi-verify"
import { plannedChanges } from "../plan-check"
import vmPlanNoChange from "../vm-plan-no-change"

// Intent: HOO-1145, the k8s-main move's checks run as read jobs from a phone.

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/terraform", () => ({ plan: jest.fn(), statePull: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const values: Record<string, string> = {
  "k8s/ip": "10.2.0.144",
  "truenas/ip": "10.5.90.74",
  "unifi/ip": "10.0.0.1",
  "proxmox/host/pve": "pve.local",
  "pve-next/host": "pve-next.local",
  "pve-node-2/host": "pve-node-2.local",
  "proxmox/username": "root@pam",
  "proxmox/password": "pw",
  "proxmox/ssh-key/public": "ssh-ed25519 AAAA proxmox",
  "dev/ssh-key/public": "ssh-ed25519 AAAA dev",
  "proxmox/nameserver": "10.0.0.2",
}
const configurationApi = { get: async (name: string) => values[name] } as any

const VM = "proxmox_vm_qemu.k8s-main-node"
// What `terraform show -json` of Terraform 1.15.3 printed for one plan of each kind of change,
// made with its built-in terraform_data resource and given the VM's address. Only the fields the
// check reads are kept.
const plans: Record<string, TerraformPlan> = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures/terraform-plans.json"), "utf8"),
)

beforeEach(() => {
  jest.clearAllMocks()
  // The state holds the VM, as `terraform state pull` prints it.
  ;(terraform.statePull as jest.Mock).mockResolvedValue(
    JSON.stringify({
      version: 4,
      resources: [
        {
          type: "proxmox_vm_qemu",
          name: "k8s-main-node",
          instances: [{ attributes: { id: "pve-next/qemu/120144" } }],
        },
      ],
    }),
  )
})

// Intent: HOO-1145, "vm-plan's job must fail unless the plan shows no change; a PASS line is not
// enough."
describe("plannedChanges", () => {
  // Rule: it is empty only when Terraform says the plan changes nothing and the VM is in it.
  // Every case: each kind of plan, with and without the VM, with and without the verdict.
  const kinds = [
    "unchanged",
    "updated",
    "replaced",
    "deleted",
    "created",
    "forgotten",
    "moved",
    "imported",
    "output-only",
  ]
  const cases = kinds.flatMap((kind) =>
    [true, false].flatMap((hasVm) =>
      [true, false].map((hasVerdict) => ({ kind, hasVm, hasVerdict })),
    ),
  )

  it.each(cases)(
    "judges a plan: $kind, VM in it $hasVm, verdict in it $hasVerdict",
    ({ kind, hasVm, hasVerdict }) => {
      const { applyable, resource_changes = [], ...rest } = plans[kind]
      const planned = plannedChanges({
        ...rest,
        ...(hasVerdict && { applyable }),
        resource_changes: resource_changes.map((one) =>
          hasVm || one.address !== VM
            ? one
            : { ...one, address: "proxmox_vm_qemu.other" },
        ),
      })
      expect(planned.length === 0).toBe(
        kind === "unchanged" && hasVm && hasVerdict,
      )
    },
  )

  it.each([
    ["moved", `${VM}: no-op, moved from proxmox_vm_qemu.k8s-main ()`],
    ["imported", "terraform_data.more: no-op, imported ()"],
    ["output-only", "output id: update"],
    ["updated", `${VM}: update (input, output)`],
  ])("names what a %s plan changes, and no value", (kind, line) => {
    expect(plannedChanges(plans[kind])).toEqual([line])
  })

  it("is not empty for a plan with no resources at all", () => {
    expect(plannedChanges({ applyable: false })).toEqual([
      `${VM} is not in the plan.`,
    ])
  })
})

describe("vm-plan/no-change", () => {
  // A job's checkout is removed with the run, also when the job is killed.
  it("saves the plan, which holds passwords, inside the checkout", async () => {
    const before = process.env.TMPDIR
    let savedIn: string | undefined
    ;(terraform.plan as jest.Mock).mockImplementation(async () => {
      savedIn = process.env.TMPDIR
      return plans.unchanged
    })
    await vmPlanNoChange(configurationApi)
    process.env.TMPDIR = before
    expect(savedIn).toBe(path.resolve(__dirname, "../../.terraform"))
  })

  it("passes on a plan that changes nothing, reading no SSH host", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue(plans.unchanged)
    const read: string[] = []
    await expect(
      vmPlanNoChange({
        get: async (name: string) => {
          read.push(name)
          return values[name]
        },
      } as any),
    ).resolves.toBeUndefined()
    expect(read).not.toContain("pve-next/host")
    expect(read).not.toContain("pve-node-2/host")
  })

  // `vm-plan` itself passes this plan.
  it("fails on the plan that only adds the storage NIC", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue({
      applyable: true,
      resource_changes: [
        {
          address: VM,
          change: {
            actions: ["update"],
            before: { network: [{ id: 0, bridge: "vmbr0" }] },
            after: {
              network: [
                { id: 0, bridge: "vmbr0" },
                { id: 1, bridge: "vmbr1", macaddr: "02:00:00:20:00:02" },
              ],
            },
          },
        },
      ],
    })
    await expect(vmPlanNoChange(configurationApi)).rejects.toThrow(
      "The plan is not empty. Nothing was changed.",
    )
  })

  it("fails on a plan that only moves a resource", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValue(plans.moved)
    await expect(vmPlanNoChange(configurationApi)).rejects.toThrow(
      "The plan is not empty. Nothing was changed.",
    )
  })
})

// Intent: HOO-1105, a job logs in with its own key only to the machine's saved host key.
describe.each([
  ["iscsi-verify", iscsiVerify],
  ["iscsi-throughput", iscsiThroughput],
])("%s", (_name, run) => {
  const folder = mkdtempSync(path.join(tmpdir(), "iscsi-job-"))
  const knownHosts = path.join(folder, "known_hosts")
  const identity = path.join(folder, "identity.pub")
  writeFileSync(
    identity,
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ job\n",
  )
  afterAll(() => rmSync(folder, { recursive: true, force: true }))
  afterEach(() => {
    delete process.env.HOME_OPS_KNOWN_HOSTS
    delete process.env.HOME_OPS_IDENTITY
  })
  const vars = () => (runPlaybook as jest.Mock).mock.calls[0][2] ?? {}

  it("checks the host key a job hands it", async () => {
    process.env.HOME_OPS_KNOWN_HOSTS = knownHosts
    process.env.HOME_OPS_IDENTITY = identity
    await run(configurationApi)
    expect(vars().ansible_host_key_checking).toBe(true)
    expect(vars().ansible_ssh_common_args).toContain(
      "-o StrictHostKeyChecking=yes",
    )
    expect(vars().ansible_ssh_common_args).toContain(
      `-o UserKnownHostsFile=${knownHosts}`,
    )
  })

  it("keeps the account's own settings outside a job", async () => {
    await run(configurationApi)
    expect(vars()).not.toHaveProperty("ansible_ssh_common_args")
    expect(vars()).not.toHaveProperty("ansible_host_key_checking")
  })
})
