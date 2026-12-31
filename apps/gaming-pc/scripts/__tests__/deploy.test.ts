import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import fs from "fs"
import path from "path"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))

const PASSWORD = `windows pa$$word 'q"$(touch x){{ 7*7 }}`
const ANDREW_PASSWORD = `andrew pa$$word 'q"{{ 7*7 }}`
const NUT_PASSWORD = `nut pa$$word 'q"{{ 7*7 }}`
// Disposable keys made with ssh-keygen; the private halves were discarded.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto home-assistant"
const SECOND_KEY =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= Andrew's laptop: {{ x }} é"
const SECRETS = [PASSWORD, ANDREW_PASSWORD, NUT_PASSWORD]

const values: Record<string, string> = {
  "gaming-pc/ip": "10.2.0.60",
  "gaming-pc/ssh-host-key": standInHostKey("gaming-pc"),
  "gaming-pc/user": "Gamer",
  "gaming-pc/username": "gamer",
  "gaming-pc/password": PASSWORD,
  "gaming-pc/andrew-password": ANDREW_PASSWORD,
  "home-assistant/ssh-key-public": `${KEY}\n`,
  // The first key again, so it is written once.
  "dev/ssh-key/public": `${SECOND_KEY}\n${KEY}\n`,
  "nut/monitor-username": "monitor",
  "nut/monitor-password": NUT_PASSWORD,
  "truenas/ip": "10.2.0.20",
  "k8s/ip": "10.2.0.10",
}

// An override of undefined leaves that item out, as if it were not in 1Password.
const configurationApi = (
  overrides: Record<string, string | undefined> = {},
) => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => {
      const value = all[name]
      if (value === undefined) {
        throw new Error(`item ${name} not found`)
      }
      return value
    }),
  } as unknown as ConfigurationApi<Configuration>
}

beforeEach(() => {
  delete process.env.GAMING_PC_STORAGE_WIPE
  delete process.env.GAMING_PC_STORAGE_REQUIRED
})

// Every file in the project, except these tests, which spell the values out.
const projectFiles = (directory = path.join(__dirname, "..", "..")): string[] =>
  fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      return ["__tests__", "node_modules"].includes(entry.name)
        ? []
        : projectFiles(full)
    }
    return entry.isFile() ? [full] : []
  })

describe("deploy", () => {
  it("runs the playbook over SSH with the PowerShell shell", async () => {
    await deploy(configurationApi())

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars, privateKey] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(playbook).toBe(path.join(__dirname, "..", "deploy.yml"))
    expect(hosts).toEqual([
      {
        machine: "gaming-pc",
        address: "10.2.0.60",
        hostKey: standInHostKey("gaming-pc"),
      },
    ])
    expect(privateKey).toBeUndefined()
    expect(vars).toEqual({
      ansible_user: "gamer",
      ansible_connection: "ssh",
      ansible_shell_type: "powershell",
      ansible_port: 22,
      user: "Gamer",
      nut_server_address: "10.2.0.20",
      nut_server_port: 3493,
      nut_ups_name: "ups",
      nut_battery_charge_floor: 30,
      nut_monitor_username: "monitor",
      nut_client_enabled: true,
      k8s_node_ip: "10.2.0.10",
      gaming_pc_storage_wipe: false,
      gaming_pc_storage_required: false,
    })
  })

  it("hands the passwords and the authorized keys to the play only as secret variables", async () => {
    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      windows_password: PASSWORD,
      andrew_password: ANDREW_PASSWORD,
      nut_monitor_password: NUT_PASSWORD,
      authorized_ssh_keys: [KEY, SECOND_KEY],
    })
    for (const value of [...SECRETS, KEY, SECOND_KEY]) {
      expect(JSON.stringify(vars)).not.toContain(value)
    }
  })

  it("turns on the games drive switches only from the environment", async () => {
    process.env.GAMING_PC_STORAGE_WIPE = "true"
    process.env.GAMING_PC_STORAGE_REQUIRED = "true"

    await deploy(configurationApi())

    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
      gaming_pc_storage_wipe: true,
      gaming_pc_storage_required: true,
    })
  })

  it("stops before the play when a key line is malformed", async () => {
    await expect(
      deploy(configurationApi({ "dev/ssh-key/public": "not a key\n" })),
    ).rejects.toThrow("dev/ssh-key/public")

    expect(runPlaybook).not.toHaveBeenCalled()
  })

  // The gaming PC deploy must not wait on the UPS installation, and both NUT
  // monitor fields stay blank until then. op read gives a blank field as "".
  it("turns the WinNUT-Client step off while both NUT monitor fields are blank, without needing truenas/ip", async () => {
    await deploy(
      configurationApi({
        "nut/monitor-username": "",
        "nut/monitor-password": "",
        "truenas/ip": undefined,
      }),
    )

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    expect((runPlaybook as jest.Mock).mock.calls[0][2]).toMatchObject({
      nut_client_enabled: false,
    })
  })

  // Windows PowerShell drops an environment variable set to an empty string,
  // so a single blank value reaches configure-nut-client.ps1 as "not set".
  it.each(["nut/monitor-username", "nut/monitor-password", "truenas/ip"])(
    "stops before the play when only %s is blank in 1Password",
    async (field) => {
      await expect(deploy(configurationApi({ [field]: "" }))).rejects.toThrow(
        `${field} is empty in 1Password`,
      )

      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  it("leaves no file in the project holding a password or a key", async () => {
    await deploy(configurationApi())

    for (const file of projectFiles()) {
      const text = fs.readFileSync(file, "utf8")
      for (const value of [...SECRETS, SECOND_KEY]) {
        expect({ file, holds: text.includes(value) }).toEqual({
          file,
          holds: false,
        })
      }
    }
  })
})
