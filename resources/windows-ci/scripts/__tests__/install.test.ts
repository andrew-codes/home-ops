import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import { spawnSync } from "node:child_process"
import path from "path"
import { cleanUp, runOnStandIn } from "../../src/test-support/proxmox"
import provision from "../provision"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// Disposable values; the key's private half was discarded.
const key =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
const values: Record<string, string> = {
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "192.0.2.12",
  "pve-next/host": "192.0.2.11",
  "pve-next/password": "not-a-real-password",
  "windows-ci/product-key": "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
  "proxmox/ssh-key/public": key,
  "dev/ssh-key/public": key,
}
const configurationApi = {
  get: async (name: string) => values[name],
} as unknown as ConfigurationApi<Configuration>

type Vm = { agent: number; boot: string }

/** The VM's settings as the real Terraform plans them, with and without the media. */
const plannedVms = (): Map<boolean, Vm> => {
  const script = path.join(__dirname, "..", "test-terraform.sh")
  const result = spawnSync("bash", [script, "-json", "-verbose"], {
    encoding: "utf8",
    // The verbose plan carries the provider's whole schema.
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (result.status !== 0) throw new Error(result.stdout + result.stderr)
  const planned = new Map<string, Vm>()
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith("{")) continue
    const message = JSON.parse(line)
    const after = message.test_plan?.resource_changes?.[0].change.after
    if (after) planned.set(message["@testrun"], after)
  }
  return new Map([
    [true, planned.get("installing_vm")!],
    [false, planned.get("installed_vm")!],
  ])
}

afterAll(cleanUp)

// Intent: provision takes a new VM to an installed one, with the install media out.
// The VM's settings come from provision.tf and the wait is the real wait-install.yml,
// against a stand-in that answers the guest agent only as Proxmox would.
test("provision completes an install, and a second run attaches no media", async () => {
  const planned = plannedVms()
  let vm: Vm | undefined
  const media: unknown[] = []

  jest.mocked(terraform.statePull).mockImplementation(async () =>
    JSON.stringify({
      resources: vm
        ? [
            {
              mode: "managed",
              type: "proxmox_vm_qemu",
              name: "windows_ci",
              instances: [
                {
                  attributes: {
                    vmid: 30400,
                    name: "windows-ci",
                    boot: vm.boot,
                  },
                },
              ],
            },
          ]
        : [],
    }),
  )
  jest.mocked(terraform.plan).mockImplementation(async (vars) => {
    media.push(vars.installMedia)
    return { resource_changes: [] } as any
  })
  jest.mocked(terraform.applyPlan).mockImplementation(async (_plan, vars) => {
    vm = planned.get(Boolean((vars as any).installMedia))
  })
  jest
    .mocked(runPlaybook)
    .mockImplementation(async (playbook, _hosts, vars) => {
      if (path.basename(playbook) !== "wait-install.yml") return
      const result = runOnStandIn(
        playbook,
        { status: "running", agent: vm?.agent === 1 },
        { ...vars, install_retries: 2, install_delay: 0 },
      )
      if (result.status !== 0) throw new Error(result.output)
    })

  await provision(configurationApi, undefined, { diskStorage: "tank" })
  await provision(configurationApi, undefined, { diskStorage: "tank" })

  expect(vm?.boot).toBe("order=scsi0")
  expect(media).toEqual([true, false, false])
}, 600_000)
