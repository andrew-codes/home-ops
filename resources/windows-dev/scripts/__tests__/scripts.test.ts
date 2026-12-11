import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import fs from "fs"
import deploy from "../deploy"
import enableSsh from "../enable-ssh"
import provision from "../provision"
import { canLogin, waitForPort } from "../ssh-probe"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/terraform", () => ({ apply: jest.fn() }))
jest.mock("../ssh-probe", () => ({
  canLogin: jest.fn(),
  waitForPort: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const PASSWORD = "windows pa$$word"
const API_PASSWORD = "root-api-password"
const PRODUCT_KEY = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"

const values: Record<string, string> = {
  "pve-next/host": "pve-next.local",
  "pve-next/password": API_PASSWORD,
  "windows-dev/ip": "10.2.0.181",
  "windows-dev/username": "dev",
  "windows-dev/password": PASSWORD,
  "windows-dev/product-key": PRODUCT_KEY,
  "windows-dev/public": "ssh-ed25519 AAA windows-dev\n",
  "dev/ssh-key/public": "ssh-ed25519 BBB other-dev\n",
}

const configurationApi = (overrides: Record<string, string | null> = {}) => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => {
      const value = all[name]
      if (value === null || value === undefined) {
        throw new Error(`item ${name} not found`)
      }
      return value
    }),
    getNames: () => Object.keys(all),
    set: jest.fn(),
  } as unknown as ConfigurationApi<Configuration>
}

const calls: string[] = []

beforeEach(() => {
  calls.length = 0
  ;(runPlaybook as jest.Mock).mockReset().mockImplementation(async () => {
    calls.push("playbook")
  })
  ;(canLogin as jest.Mock).mockReset().mockResolvedValue(true)
  ;(waitForPort as jest.Mock).mockReset().mockResolvedValue(undefined)
  ;(terraform.apply as jest.Mock).mockReset().mockImplementation(async () => {
    calls.push("terraform")
  })
})

describe("provision", () => {
  it("prepares the host, then lets Terraform create the VM", async () => {
    await provision(configurationApi(), undefined, {})

    expect(calls).toEqual(["playbook", "terraform", "playbook"])
  })

  it("answers the Windows ISO's boot prompt after the VM is created", async () => {
    await provision(configurationApi())

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[1]
    expect(playbook).toMatch(/src\/provision\/press-boot-key\.yml$/)
    expect(hosts).toEqual(["pve-next.local"])
    expect(vars).toEqual({ pve_node: "pve-next", vm_id: "30000" })
  })

  it("runs the prepare playbook against pve-next with the install media on", async () => {
    await provision(configurationApi())

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/provision\/pve-prepare\.yml$/)
    expect(hosts).toEqual(["pve-next.local"])
    expect(vars).toEqual({
      install_media: true,
      pve_node: "pve-next",
      gpu_mapping_id: "rtx5080-gpu",
      gpu_audio_mapping_id: "rtx5080-audio",
      windows_username: "dev",
      authorized_ssh_key: "ssh-ed25519 AAA windows-dev",
      guest_ip: "10.2.0.181",
    })
  })

  it("hands the Windows password and product key to the playbook only through the secret file", async () => {
    await provision(configurationApi())

    const [, , vars, privateKey, secretVars] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(secretVars).toEqual({
      windows_password: PASSWORD,
      windows_product_key: PRODUCT_KEY,
    })
    expect(privateKey).toBeUndefined()
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
    expect(JSON.stringify(vars)).not.toContain(PRODUCT_KEY)
  })

  it("never gives Terraform the Windows credentials", async () => {
    await provision(configurationApi())

    const [terraformVars] = (terraform.apply as jest.Mock).mock.calls[0]
    expect(JSON.stringify(terraformVars)).not.toContain(PASSWORD)
    expect(JSON.stringify(terraformVars)).not.toContain(PRODUCT_KEY)
  })

  it("applies the VM definition to pve-next with a fixed guest id", async () => {
    await provision(configurationApi())

    const [vars, cwd] = (terraform.apply as jest.Mock).mock.calls[0]
    expect(vars).toEqual({
      pmApiUrl: "https://pve-next.local:8006/api2/json",
      pmUsername: "root@pam",
      pmPassword: API_PASSWORD,
      targetNode: "pve-next",
      vmId: "30000",
      diskStorage: "local-lvm",
      gpuMappingId: "rtx5080-gpu",
      gpuAudioMappingId: "rtx5080-audio",
      installMedia: true,
    })
    expect(cwd).toMatch(/src\/provision$/)
  })

  it("installs without a product key when 1Password has none", async () => {
    await provision(configurationApi({ "windows-dev/product-key": null }))

    const [, , , , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars.windows_product_key).toBe("")
  })

  it("detaches the install media before it removes the autounattend ISO", async () => {
    await provision(configurationApi(), undefined, { installMedia: "false" })

    expect(calls).toEqual(["terraform", "playbook"])
    expect((runPlaybook as jest.Mock).mock.calls[0][0]).toMatch(
      /pve-prepare\.yml$/,
    )
    expect((terraform.apply as jest.Mock).mock.calls[0][0].installMedia).toBe(
      false,
    )
    expect((runPlaybook as jest.Mock).mock.calls[0][2].install_media).toBe(
      false,
    )
  })

  it("treats a boolean false option like the string", async () => {
    await provision(configurationApi(), undefined, { installMedia: false })

    expect(calls).toEqual(["terraform", "playbook"])
  })

  it.each([
    "pve-next/host",
    "pve-next/password",
    "windows-dev/username",
    "windows-dev/password",
    "windows-dev/public",
  ])("stops, naming %s, when it is missing", async (name) => {
    await expect(
      provision(configurationApi({ [name]: "" }), undefined, {}),
    ).rejects.toThrow(name)
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(terraform.apply).not.toHaveBeenCalled()
  })
})

describe("deploy", () => {
  it("runs the guest playbook over SSH with the PowerShell shell", async () => {
    await deploy(configurationApi())

    const [playbook, hosts, vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(playbook).toMatch(/src\/deployment\/deploy\.yml$/)
    expect(hosts).toEqual(["10.2.0.181"])
    expect(vars).toMatchObject({
      ansible_user: "dev",
      ansible_connection: "ssh",
      ansible_shell_type: "powershell",
    })
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
  })

  it("offers only the windows-dev/public key, matched in the SSH agent by its public half", async () => {
    let keyFile = ""
    ;(runPlaybook as jest.Mock).mockImplementation(async (_p, _h, vars) => {
      const args: string = vars.ansible_ssh_common_args
      expect(args).toContain("-o IdentitiesOnly=yes")
      expect(args).toContain("-o PreferredAuthentications=publickey")
      keyFile = args.match(/IdentityFile=(\S+)/)![1]
      expect(fs.readFileSync(keyFile, "utf8")).toBe(
        "ssh-ed25519 AAA windows-dev\n",
      )
    })

    await deploy(configurationApi())

    expect(keyFile).not.toBe("")
    expect(fs.existsSync(keyFile)).toBe(false)
  })

  it("leaves a guest whose SSH works alone: no enable-ssh, one playbook", async () => {
    await deploy(configurationApi())

    expect(canLogin).toHaveBeenCalledWith(
      "10.2.0.181",
      "dev",
      expect.stringContaining("IdentitiesOnly=yes"),
    )
    expect(runPlaybook).toHaveBeenCalledTimes(1)
    expect(waitForPort).not.toHaveBeenCalled()
  })

  it("runs enable-ssh on pve-next first, waits for port 22, then deploys when SSH does not work", async () => {
    ;(canLogin as jest.Mock).mockResolvedValue(false)
    ;(waitForPort as jest.Mock).mockImplementation(async () => {
      calls.push("wait")
    })

    await deploy(configurationApi())

    expect(calls).toEqual(["playbook", "wait", "playbook"])
    const [first, second] = (runPlaybook as jest.Mock).mock.calls
    expect(first[0]).toMatch(/src\/provision\/enable-ssh\.yml$/)
    expect(first[1]).toEqual(["pve-next.local"])
    expect(first[2]).toEqual({
      pve_node: "pve-next",
      vm_id: "30000",
      authorized_ssh_key: "ssh-ed25519 AAA windows-dev",
      guest_ip: "10.2.0.181",
    })
    expect(second[0]).toMatch(/src\/deployment\/deploy\.yml$/)
    expect(waitForPort).toHaveBeenCalledWith(
      "10.2.0.181",
      22,
      expect.any(Number),
      expect.stringContaining("windows-dev-enable-ssh.log"),
    )
    expect(JSON.stringify((runPlaybook as jest.Mock).mock.calls)).not.toContain(
      PASSWORD,
    )
  })

  it("stops with the wait error, without deploying, when port 22 never opens", async () => {
    ;(canLogin as jest.Mock).mockResolvedValue(false)
    ;(waitForPort as jest.Mock).mockRejectedValue(
      new Error("still does not answer on port 22"),
    )

    await expect(deploy(configurationApi())).rejects.toThrow("port 22")
    expect(runPlaybook).toHaveBeenCalledTimes(1)
  })

  it("stops, naming windows-dev/public, when the key is missing", async () => {
    await expect(
      deploy(configurationApi({ "windows-dev/public": "" })),
    ).rejects.toThrow("windows-dev/public")
  })

  it("stops, naming windows-dev/ip, when the address is missing", async () => {
    await expect(
      deploy(configurationApi({ "windows-dev/ip": "" })),
    ).rejects.toThrow("windows-dev/ip")
  })
})

describe("enable-ssh", () => {
  it("runs the recovery playbook on pve-next with the public key only", async () => {
    await enableSsh(configurationApi())

    const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
      .mock.calls[0]
    expect(playbook).toMatch(/src\/provision\/enable-ssh\.yml$/)
    expect(hosts).toEqual(["pve-next.local"])
    expect(vars).toEqual({
      pve_node: "pve-next",
      vm_id: "30000",
      authorized_ssh_key: "ssh-ed25519 AAA windows-dev",
      guest_ip: "10.2.0.181",
    })
    expect(secretVars).toBeUndefined()
    expect(JSON.stringify((runPlaybook as jest.Mock).mock.calls)).not.toContain(
      PASSWORD,
    )
  })

  it.each(["pve-next/host", "windows-dev/public", "windows-dev/ip"])(
    "stops, naming %s, when it is missing",
    async (name) => {
      await expect(enableSsh(configurationApi({ [name]: "" }))).rejects.toThrow(
        name,
      )
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )
})
