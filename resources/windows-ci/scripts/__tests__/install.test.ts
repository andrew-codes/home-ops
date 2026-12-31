import { runPlaybook } from "@ha/ansible"
import { needsAnsible } from "@ha/ansible/testing/needs-ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  cleanUp,
  runOnStandIn,
  temporaryDirectory,
} from "../../src/test-support/proxmox"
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
  "pve-node-2/ssh-host-key": standInHostKey("pve-node-2"),
  "pve-next/host": "192.0.2.11",
  "pve-next/password": "not-a-real-password",
  "windows-ci/product-key": "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE",
  "proxmox/ssh-key/public": key,
  "dev/ssh-key/public": key,
}
const configurationApi = {
  get: async (name: string) => values[name],
} as unknown as ConfigurationApi<Configuration>

type Vm = { agent: number; boot: string; vmid: number; name: string }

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

// Made by the first test that runs: a beforeAll would also plan where Ansible is missing.
let plans: ReturnType<typeof plannedVms> | undefined
afterAll(cleanUp)

const setup = () => {
  const planned = (plans ??= plannedVms())
  const dir = temporaryDirectory()
  const storage = path.join(dir, "custom-local-storage")
  const staging = path.join(dir, "staging")
  const iso = path.join(storage, "template/iso/windows-ci-autounattend.iso")
  let vm: Vm | undefined
  let failCleanup = false
  const applies: string[] = []
  const writes: string[] = []

  jest.mocked(terraform.statePull).mockImplementation(async () =>
    JSON.stringify({
      version: 4,
      resources: vm
        ? [
            {
              mode: "managed",
              type: "proxmox_vm_qemu",
              name: "windows_ci",
              instances: [{ attributes: vm }],
            },
          ]
        : [],
    }),
  )
  jest.mocked(terraform.plan).mockImplementation(async (vars) => {
    const next = planned.get(Boolean(vars?.installMedia))!
    const action = !vm ? "create" : vm.boot === next.boot ? "no-op" : "update"
    return {
      file: "stand-in.tfplan",
      resource_changes: [
        {
          address: "proxmox_vm_qemu.windows_ci",
          change: { actions: [action] },
        },
      ],
    }
  })
  jest.mocked(terraform.applyPlan).mockImplementation(async (plan, vars) => {
    const action = (plan as Awaited<ReturnType<typeof terraform.plan>>)
      .resource_changes![0].change.actions[0]
    applies.push(action)
    const next = planned.get(Boolean(vars?.installMedia))!
    if (action === "create") vm = { ...next }
    if (action === "update") Object.assign(vm!, next)
  })
  jest
    .mocked(runPlaybook)
    .mockImplementation(async (playbook, _hosts, vars, _key, secrets) => {
      const name = path.basename(playbook)
      if (name !== "pve-prepare.yml" && name !== "wait-install.yml") return
      const result = runOnStandIn(
        playbook,
        {
          status: "running",
          agent: vm?.agent === 1,
          answers: {
            "/cluster/status": [
              { type: "cluster", name: "home", nodes: 2, quorate: 1 },
              { type: "node", name: "pve-next", local: 0, online: 1 },
              { type: "node", name: "node-b", local: 1, online: 1 },
            ],
            "/cluster/resources": vm
              ? [
                  {
                    type: "qemu",
                    vmid: vm.vmid,
                    name: vm.name,
                    node: "node-b",
                    status: "running",
                    maxmem: 8192 * 1048576,
                  },
                ]
              : [],
            "/storage/tank": { type: "lvmthin" },
            "/storage/local": {
              type: "dir",
              content: "iso",
              ...(failCleanup && vars?.media_action === "remove"
                ? {}
                : { path: storage }),
            },
            "/nodes/node-b/storage/tank/status": {
              content: "images,rootdir",
              avail: 900 * 1073741824,
            },
            "/nodes/node-b/status": { memory: { total: 132595118080 } },
            "/nodes/node-b/qemu/30400/pending": [
              { key: "boot", value: vm?.boot },
              { key: "scsi0", value: "tank:vm-30400-disk-0,size=80G" },
            ],
            "/nodes/node-b/storage/nas-iso/content": [
              { volid: "nas-iso:iso/Win11_25H2_English_x64.iso" },
              { volid: "nas-iso:iso/virtio-win-0.1.285.iso" },
            ],
          },
        },
        {
          ...vars,
          windows_password: secrets?.windows_password,
          windows_product_key: secrets?.windows_product_key,
          authorized_ssh_keys: [key],
          unattend_owner: os.userInfo().username,
          unattend_group: String(process.getgid?.() ?? 0),
          unattend_staging_dir: staging,
          tfvars_path: path.join(dir, "windows-ci.auto.tfvars.json"),
          install_retries: 2,
          install_delay: 0,
        },
        dir,
      )
      writes.push(...result.writes)
      if (result.status !== 0) throw new Error(result.output)
    })

  return {
    run: () => provision(configurationApi, undefined, { diskStorage: "tank" }),
    vm: () => vm,
    credentialFiles: () => [iso, staging].filter(fs.existsSync),
    iso,
    staging,
    applies,
    writes,
    setCleanupFailure: (fail: boolean) => {
      failCleanup = fail
    },
  }
}

// The reported first create reused the check from before Terraform created the VM.
needsAnsible(test)(
  "first create removes both credential artifacts and a completed retry does not reattach media",
  async () => {
    const { run, vm, credentialFiles, applies } = setup()

    await run()
    expect(vm()).toMatchObject({
      vmid: 30400,
      name: "windows-ci",
      boot: "order=scsi0",
    })
    expect(credentialFiles()).toEqual([])

    await run()
    expect(applies).toEqual(["create", "update", "no-op"])
  },
  240_000,
)

// The reported interrupted install already detached its media. It left credentials on the node.
needsAnsible(test)(
  "retry cleans both artifacts from the same detached VM without recreating or restaging",
  async () => {
    const {
      run,
      vm,
      credentialFiles,
      iso,
      staging,
      applies,
      writes,
      setCleanupFailure,
    } = setup()
    setCleanupFailure(true)

    await expect(run()).rejects.toThrow(
      /Mandatory variable 'path' not defined[\s\S]*local:iso\/windows-ci-autounattend\.iso[\s\S]*\/var\/lib\/windows-ci-unattend/,
    )
    const original = vm()
    expect(original).toMatchObject({ vmid: 30400, boot: "order=scsi0" })
    expect(credentialFiles()).toEqual([iso, staging])
    writes.length = 0

    setCleanupFailure(false)
    await run()
    expect(vm()).toBe(original)
    expect(writes).toEqual([])
    expect(applies).toEqual(["create", "update", "no-op"])
    expect(credentialFiles()).toEqual([])
  },
  240_000,
)
