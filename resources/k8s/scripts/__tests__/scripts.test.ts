import { runPlaybook } from "@ha/ansible"
import { checkHostKeys, saveRebuiltHostKey } from "@ha/ssh-public-keys"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import path from "path"
import backup from "../backup"
import deploy from "../deploy"
import deployUpgrade from "../deploy-upgrade"
import iscsi from "../iscsi"
import iscsiThroughput from "../iscsi-throughput"
import iscsiVerify from "../iscsi-verify"
import kernelLimits from "../kernel-limits"
import kernelLimitsVerify from "../kernel-limits-verify"
import runMove from "../move-node"
import provision from "../provision"
import reset from "../reset"
import { terraformSettings, vmSettings } from "../vm"
import { runningNode } from "../vm-node"

// After its play, a move that a broken guard let through would wait for the live cluster.
jest.mock("node:child_process", () => ({
  ...jest.requireActual("node:child_process"),
  spawn: () => {
    throw new Error("These tests start no program")
  },
}))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
// What the check and the saving do on real machines is tested in @ha/ssh-public-keys and scripts/tests.
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  checkHostKeys: jest.fn(),
  saveRebuiltHostKey: jest.fn(),
}))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  apply: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock("@ha/kubectl", () => ({
  kubectl: () => ({
    exec: jest.fn().mockResolvedValue(
      JSON.stringify({
        data: { "config.conf": "maxPerCore: null" },
      }),
    ),
    patch: jest.fn(),
  }),
}))
jest.mock("fs/promises")
jest.mock("../vm-node", () => ({ runningNode: jest.fn() }))

beforeEach(() => {
  ;(runningNode as jest.Mock).mockResolvedValue("node-b")
})

// Disposable keys made with ssh-keygen; the private halves were discarded.
const PROXMOX_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox"
const DEV_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKNAMgbIuirqAb8/ldNSgYYDdzpQeKD4BKX4oFuVucXP dev"
const DEV_KEY_2 =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's laptop: second"

const machine = (name: string, address: string) => ({
  machine: name,
  address,
  hostKey: standInHostKey(name),
})
const K8S_MAIN = machine("k8s-main", "10.2.0.144")
const PVE_NEXT = machine("pve-next", "pve-next.local")
const PVE_NODE_2 = machine("pve-node-2", "pve-node-2.local")

const values: Record<string, string> = {
  "k8s/ssh-host-key": K8S_MAIN.hostKey,
  "pve-next/ssh-host-key": PVE_NEXT.hostKey,
  "pve-node-2/ssh-host-key": PVE_NODE_2.hostKey,
  env: "production",
  "k8s/ip": "10.2.0.144",
  "truenas/ip": "10.5.90.74",
  "k8s/pod-network-cidr": "10.244.0.0/16",
  "unifi/ip": "10.0.0.1",
  "pve-next/host": "pve-next.local",
  "pve-next/password": "pw",
  // The second node's name in Proxmox is this field, not the title of its item.
  "pve-node-2/hostname": "node-b",
  "pve-node-2/host": "pve-node-2.local",
  "proxmox/ssh-key/public": PROXMOX_KEY,
  "dev/ssh-key/public": `${DEV_KEY}\r\n${DEV_KEY_2}\n`,
  "proxmox/nameserver": "10.0.0.2",
}

// Returns plain strings, like the 1Password and workspace readers do.
const createApi = (overrides: Record<string, string | undefined> = {}) => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => all[name]),
    set: jest.fn(),
    getNames: jest.fn(() => Object.keys(all)),
  } as any
}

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

beforeEach(() => {
  // What `terraform state pull` prints when the key holds no state.
  ;(terraform.statePull as jest.Mock).mockResolvedValue(emptyKeyState)
  ;(fs.readFile as jest.Mock).mockResolvedValue("kubeconfig")
  ;(fs.mkdir as jest.Mock).mockResolvedValue(undefined)
  ;(fs.access as jest.Mock).mockResolvedValue(undefined)
  ;(fs.unlink as jest.Mock).mockResolvedValue(undefined)
  // The VM already exists with the CPU type provision.tf names: nothing to change.
  ;(terraform.plan as jest.Mock).mockResolvedValue({ resource_changes: [] })
})

describe("k8s scripts read configuration values as strings", () => {
  it.each([
    ["backup", backup],
    ["deploy-upgrade", deployUpgrade],
    ["reset", reset],
    ["deploy", deploy],
    ["iscsi", iscsi],
    ["iscsi-verify", iscsiVerify],
    ["iscsi-throughput", iscsiThroughput],
    ["kernel-limits", kernelLimits],
    ["kernel-limits-verify", kernelLimitsVerify],
  ])("%s runs its playbook against the k8s/ip host", async (_name, script) => {
    await (script as any)(createApi(), {}, {})

    expect((runPlaybook as jest.Mock).mock.calls[0][1]).toEqual([K8S_MAIN])
  })

  // One applies the limit and the other must stay read-only.
  it.each([
    ["kernel-limits", kernelLimits, "kernel-limits.yml"],
    ["kernel-limits-verify", kernelLimitsVerify, "verify-kernel-limits.yml"],
  ])("%s runs %s", async (_name, script, playbook) => {
    await script(createApi())

    expect(
      path.basename((runPlaybook as jest.Mock).mock.calls[0][0] as string),
    ).toBe(playbook)
  })

  it("iscsi-verify passes the TrueNAS address from truenas/ip", async () => {
    await iscsiVerify(createApi())

    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toEqual({
      truenasIp: "10.5.90.74",
    })
  })

  it("deploy passes the pod network from k8s/pod-network-cidr", async () => {
    await deploy(createApi(), {}, {})

    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
      podNetwork: "10.244.0.0/16",
      podNetworkSubnet: "10.244.0.0/24",
      env: "production",
    })
  })

  it("provision passes every configuration value to Terraform", async () => {
    await provision(createApi(), {}, {})

    expect((terraform.applyPlan as jest.Mock).mock.calls[0][1]).toEqual({
      ip: "10.2.0.144/8",
      gateway: "10.0.0.1",
      pmApiUrl: "https://pve-next.local:8006/api2/json",
      pmUsername: "root@pam",
      pmPassword: "pw",
      hostname: "k8s-main",
      sshKey: `${PROXMOX_KEY}\n${DEV_KEY}\n${DEV_KEY_2}`,
      nameserver: "10.0.0.2",
      vmId: "120144",
      targetNode: "node-b",
      sourceTemplateId: "9001",
    })
    const [, hosts, , , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(hosts).toEqual([PVE_NODE_2])
    expect(secretVars).toEqual({
      ssh_public_keys: [PROXMOX_KEY, DEV_KEY, DEV_KEY_2].map((key) => ({
        __ansible_unsafe: key,
      })),
    })
  })

  // The deploy at the end signs in to the new VM, whose host key nothing has saved before.
  it("provision checks both nodes first and saves the VM's host key before the deploy", async () => {
    const steps: string[] = []
    ;(checkHostKeys as jest.Mock).mockImplementation(async (hosts) => {
      steps.push(`check ${hosts.map((host) => host.machine).join(" ")}`)
    })
    ;(runningNode as jest.Mock).mockImplementation(async (host) => {
      steps.push(`read ${host.machine}`)
      return undefined
    })
    ;(runPlaybook as jest.Mock).mockImplementation(async (playbook) => {
      steps.push(path.basename(playbook))
    })
    ;(saveRebuiltHostKey as jest.Mock).mockImplementation(
      async (name, holder) => {
        steps.push(`save ${name} through ${holder.machine}`)
      },
    )

    await provision(createApi(), {}, {})

    expect(steps).toEqual([
      "check pve-next pve-node-2",
      "read pve-next",
      "pve-prepare.yml",
      "provision.yml",
      "save k8s-main through pve-node-2",
      "deploy.yml",
    ])
  })

  it("provision writes nothing when a node is refused", async () => {
    ;(checkHostKeys as jest.Mock).mockRejectedValueOnce(new Error("refused"))

    await expect(provision(createApi(), {}, {})).rejects.toThrow("refused")

    expect(runningNode).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  it("provision refuses while the VM runs on pve-next, before any write", async () => {
    ;(runningNode as jest.Mock).mockResolvedValueOnce("pve-next")

    await expect(provision(createApi(), {}, {})).rejects.toThrow(
      "k8s-main runs on pve-next, and provision targets node-b",
    )
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  // Proxmox moves the VM to the name it is given, so the play gets the node's own, with the address
  // that tells it is that node.
  it("move-node hands the play the target's own name and address", async () => {
    await runMove(createApi(), "plan")

    expect(runPlaybook).toHaveBeenCalledWith(
      expect.stringMatching(/move-node\.yml$/),
      [PVE_NEXT],
      {
        move_mode: "plan",
        to_node: "node-b",
        to_address: "pve-node-2.local",
        to_host_key: PVE_NODE_2.hostKey,
      },
    )
  })

  // HOO-1363: "compares each machine's SSH host key with the saved one before it signs in". The play
  // signs in to both nodes, to the second one from pve-next.
  it("move-node starts no play before both nodes showed their saved keys, and none when one is refused", async () => {
    let refuse = (_: Error): void => {}
    const asked = new Promise<void>((resolve) =>
      (checkHostKeys as jest.Mock).mockImplementationOnce(() => {
        resolve()
        return new Promise((_, reject) => (refuse = reject))
      }),
    )
    const ended = runMove(createApi(), "move").then(
      () => "the move went on",
      (error: Error) => error.message,
    )

    // A move that never asks ends first.
    await Promise.race([asked, ended])
    expect(checkHostKeys).toHaveBeenCalledWith([PVE_NEXT, PVE_NODE_2])
    await new Promise(setImmediate)
    expect(runPlaybook).not.toHaveBeenCalled()

    refuse(new Error("refused"))
    expect(await ended).toBe("refused")
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  // Every script that describes the VM reads the target here, and provision resets kubeadm where
  // the VM runs on it, so the node the VM leaves is no target.
  it.each(["pve-next", "PVE-Next", "pve-next ", "two nodes"])(
    "neither provision nor move-node takes %j for the second node",
    async (name) => {
      const api = createApi({ "pve-node-2/hostname": name })
      ;(runningNode as jest.Mock).mockResolvedValue("pve-next")

      for (const start of [
        () => provision(api, {}, {}),
        () => runMove(api, "move"),
      ]) {
        await expect(start()).rejects.toThrow(
          "The hostname field of the pve-node-2 item must be the second node's own host name",
        )
      }
      expect(runPlaybook).not.toHaveBeenCalled()
      expect(terraform.applyPlan).not.toHaveBeenCalled()
    },
  )

  // A rebuild: no guest holds the ID, so the plan creates the VM on the target node, whose template
  // pve-prepare builds there first.
  it("provision creates the VM on the target node when no guest holds its ID", async () => {
    ;(runningNode as jest.Mock).mockResolvedValueOnce(undefined)

    await provision(createApi(), {}, {})

    const [, hosts] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(hosts).toEqual([PVE_NODE_2])
    expect(terraform.applyPlan).toHaveBeenCalledTimes(1)
  })

  it("provision refuses a plan that changes the running VM's CPU type, before any write", async () => {
    ;(terraform.plan as jest.Mock).mockResolvedValueOnce({
      resource_changes: [
        {
          address: "proxmox_vm_qemu.k8s-main-node",
          change: {
            actions: ["update"],
            before: { cpu: [{ type: "host", sockets: 1, cores: 16 }] },
            after: { cpu: [{ type: "x86-64-v3", sockets: 1, cores: 16 }] },
          },
        },
      ],
    })

    await expect(provision(createApi(), {}, {})).rejects.toThrow(
      "Run move-node restart first, at a time you choose. Nothing was changed.",
    )
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })

  it("provision stops before any write when a key line is not a public key", async () => {
    await expect(
      provision(
        createApi({ "dev/ssh-key/public": `${DEV_KEY}\nhello` }),
        {},
        {},
      ),
    ).rejects.toThrow("dev/ssh-key/public, line 2")
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})

// Intent: HOO-217, the old-container check reads the shared state through Terraform, so it
// works with the bucket and not with a file in the clone.
describe("provision with the state of the old LXC container", () => {
  it("stops before any write, without a state file in the clone", async () => {
    ;(terraform.statePull as jest.Mock).mockResolvedValue(
      JSON.stringify({
        resources: [
          { mode: "managed", type: "proxmox_lxc", name: "k8s-main-node" },
        ],
      }),
    )

    await expect(provision(createApi(), {}, {})).rejects.toThrow(
      "still tracks an LXC container",
    )
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})

// Intent: HOO-217, the prepare play stops before it writes when the guest exists and the
// shared state does not hold it, so provision has to tell it which it is.
describe("provision and the state of the running VM", () => {
  it.each([
    ["holds the VM", "pve-next/qemu/120144", true],
    ["holds the VM after its move", "node-b/qemu/120144", true],
    ["holds another guest", "pve-next/qemu/100", false],
  ])(
    "tells the prepare playbook when the state %s",
    async (_name, id, held) => {
      ;(terraform.statePull as jest.Mock).mockResolvedValue(
        JSON.stringify({
          resources: [
            {
              type: "proxmox_vm_qemu",
              name: "k8s-main-node",
              instances: [{ attributes: { id } }],
            },
          ],
        }),
      )

      await provision(createApi(), {}, {})

      expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
        vm_id: "120144",
        vm_in_state: held,
      })
    },
  )

  it("tells it the VM is not in the state when the key holds no state", async () => {
    await provision(createApi(), {}, {})

    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
      vm_in_state: false,
    })
  })
})

describe("the VM settings", () => {
  // Intent: HOO-3, key-list edits must not block the NIC-only workflow. vm-plan and
  // vm-apply read the settings without installing keys, so a malformed line in a key
  // field must not stop them before the plan guard runs.
  const bad = () => createApi({ "dev/ssh-key/public": "hello" })

  it("rejects a malformed key list where keys can be installed", async () => {
    await expect(vmSettings(bad())).rejects.toThrow(
      "dev/ssh-key/public, line 1",
    )
  })

  it("reads the same fields as written, without validating them, for the NIC-only path", async () => {
    const settings = await terraformSettings(bad(), { installKeys: false })
    expect(settings.terraformVars.sshKey).toBe(`${PROXMOX_KEY}\nhello`)
    expect(settings.sshPublicKeys).toEqual([])
  })
})

describe("k8s scripts fail fast on a missing configuration value", () => {
  it.each([
    ["backup", backup, "k8s/ip"],
    ["deploy-upgrade", deployUpgrade, "k8s/ip"],
    ["reset", reset, "k8s/ip"],
    ["deploy", deploy, "k8s/pod-network-cidr"],
    ["iscsi", iscsi, "k8s/ip"],
    ["iscsi-verify", iscsiVerify, "k8s/ip"],
    ["iscsi-throughput", iscsiThroughput, "k8s/ip"],
    ["iscsi-verify", iscsiVerify, "truenas/ip"],
    ["kernel-limits", kernelLimits, "k8s/ip"],
    ["kernel-limits-verify", kernelLimitsVerify, "k8s/ip"],
    ["provision", provision, "proxmox/nameserver"],
    ["provision", provision, "dev/ssh-key/public"],
    ["provision", provision, "unifi/ip"],
    ["provision", provision, "pve-next/password"],
  ])("%s names %s when it is empty", async (_name, script, key) => {
    for (const missing of ["", undefined]) {
      await expect(
        (script as any)(createApi({ [key]: missing }), {}, {}),
      ).rejects.toThrow(`"${key}"`)
    }

    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})
