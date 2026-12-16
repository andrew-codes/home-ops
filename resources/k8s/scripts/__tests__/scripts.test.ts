import { runPlaybook } from "@ha/ansible"
import * as terraform from "@ha/terraform"
import fs from "fs/promises"
import path from "path"
import backup from "../backup"
import deploy from "../deploy"
import deployUpgrade from "../deploy-upgrade"
import iscsi from "../iscsi"
import iscsiVerify from "../iscsi-verify"
import kernelLimits from "../kernel-limits"
import kernelLimitsVerify from "../kernel-limits-verify"
import provision from "../provision"
import reset from "../reset"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/terraform", () => ({ apply: jest.fn() }))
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

const values: Record<string, string> = {
  env: "production",
  "k8s/ip": "10.2.0.144",
  "truenas/ip": "10.5.90.74",
  "k8s/pod-network-cidr": "10.244.0.0/16",
  "unifi/ip": "10.0.0.1",
  "proxmox/host/pve": "pve.local",
  "pve-next/host": "pve-next.local",
  "proxmox/username": "root@pam",
  "proxmox/password": "pw",
  "proxmox/ssh-key/public": "ssh-ed25519 AAA proxmox",
  "dev/ssh-key/public": "ssh-ed25519 BBB dev",
  "proxmox/nameserver": "10.0.0.2",
  "proxmox/vm-template-id": "9000",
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

beforeEach(() => {
  ;(fs.readFile as jest.Mock).mockResolvedValue("kubeconfig")
  ;(fs.mkdir as jest.Mock).mockResolvedValue(undefined)
  ;(fs.access as jest.Mock).mockResolvedValue(undefined)
  ;(fs.unlink as jest.Mock).mockResolvedValue(undefined)
})

describe("k8s scripts read configuration values as strings", () => {
  it.each([
    ["backup", backup],
    ["deploy-upgrade", deployUpgrade],
    ["reset", reset],
    ["deploy", deploy],
    ["iscsi", iscsi],
    ["iscsi-verify", iscsiVerify],
    ["kernel-limits", kernelLimits],
    ["kernel-limits-verify", kernelLimitsVerify],
  ])("%s runs its playbook against the k8s/ip host", async (_name, script) => {
    await (script as any)(createApi(), {}, {})

    expect((runPlaybook as jest.Mock).mock.calls[0][1]).toEqual(["10.2.0.144"])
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

    expect((terraform.apply as jest.Mock).mock.calls[0][0]).toEqual({
      ip: "10.2.0.144/8",
      gateway: "10.0.0.1",
      pmApiUrl: "https://pve.local/api2/json",
      pmUsername: "root@pam",
      pmPassword: "pw",
      hostname: "k8s-main",
      sshKey: "ssh-ed25519 AAA proxmox\nssh-ed25519 BBB dev",
      nameserver: "10.0.0.2",
      vmId: "120144",
      targetNode: "pve-next",
      sourceTemplateId: "9000",
    })
    expect((runPlaybook as jest.Mock).mock.calls[0][1]).toEqual([
      "pve-next.local",
    ])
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
    ["iscsi-verify", iscsiVerify, "truenas/ip"],
    ["kernel-limits", kernelLimits, "k8s/ip"],
    ["kernel-limits-verify", kernelLimitsVerify, "k8s/ip"],
    ["provision", provision, "proxmox/nameserver"],
    ["provision", provision, "proxmox/vm-template-id"],
    ["provision", provision, "dev/ssh-key/public"],
    ["provision", provision, "unifi/ip"],
  ])("%s names %s when it is empty", async (_name, script, key) => {
    for (const missing of ["", undefined]) {
      await expect(
        (script as any)(createApi({ [key]: missing }), {}, {}),
      ).rejects.toThrow(`"${key}"`)
    }

    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.apply).not.toHaveBeenCalled()
  })
})
