import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import fs from "fs"
import path from "path"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const PASSWORD = `windows pa$$word 'q"$(touch x){{ 7*7 }}`
// Not real keys: the shape is a private key file's, several lines.
const NAS_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nNASTESTNOTREAL\n-----END OPENSSH PRIVATE KEY-----\n"
const DEPLOY_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nDEPLOYTESTNOTREAL\n-----END OPENSSH PRIVATE KEY-----\n"
const PEM_KEY =
  "-----BEGIN RSA PRIVATE KEY-----\nPEMTESTNOTREAL\n-----END RSA PRIVATE KEY-----\n"

// 1Password keeps a key on one line, its line breaks written as \n.
const stored = (key: string) => key.trimEnd().replace(/\n/g, "\\n")

const windows = {
  ip: "10.2.0.70",
  username: "winuser",
  password: PASSWORD,
  os: "windows",
  profileName: "Win User",
}
const mac = { ip: "10.2.0.71", username: "macuser", os: "macOS" }

const configurationApi = (
  backups: object[],
  overrides: Record<string, string> = {},
) => {
  const all: Record<string, string> = {
    "backup/config": JSON.stringify(backups),
    "backup/nas/ssh-key/private": stored(NAS_KEY),
    "backup/ssh-key/private": stored(DEPLOY_KEY),
    ...overrides,
  }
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

const agentDuringPlays: Array<string | undefined> = []

beforeEach(() => {
  agentDuringPlays.length = 0
  delete process.env.ANSIBLE_SSH_AGENT
  ;(runPlaybook as jest.Mock).mockImplementation(async () => {
    agentDuringPlays.push(process.env.ANSIBLE_SSH_AGENT)
  })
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

const deploymentPath = (playbook: string) =>
  path.join(__dirname, "..", "..", "src", "deployment", playbook)
const artifactPath = (backup: { ip: string; username: string }) =>
  path.join(__dirname, "..", "..", "._packaged", backup.ip, backup.username)

describe("deploy", () => {
  it("runs the Windows play over WinRM, its password and the NAS key only as secret variables", async () => {
    await deploy(configurationApi([windows]))

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars, privateKey, secretVars] = (
      runPlaybook as jest.Mock
    ).mock.calls[0]
    expect(playbook).toBe(deploymentPath("windows_deploy.yml"))
    expect(hosts).toEqual(["10.2.0.70"])
    expect(privateKey).toBeUndefined()
    expect(vars).toEqual({
      ansible_user: "winuser",
      ansible_port: 5986,
      ansible_winrm_transport: "basic",
      ansible_winrm_server_cert_validation: "ignore",
      profileName: "Win User",
      artifactPath: artifactPath(windows),
    })
    expect(secretVars).toEqual({
      ansible_password: PASSWORD,
      nas_ssh_key: NAS_KEY,
    })
  })

  it("runs the Mac play with the deploy key and the NAS key only as secret variables", async () => {
    await deploy(configurationApi([mac]))

    const [playbook, hosts, vars, privateKey, secretVars] = (
      runPlaybook as jest.Mock
    ).mock.calls[0]
    expect(playbook).toBe(deploymentPath("osx_deploy.yml"))
    expect(hosts).toEqual(["10.2.0.71"])
    expect(privateKey).toBeUndefined()
    expect(vars).toEqual({
      ansibleUser: "macuser",
      artifactPath: artifactPath(mac),
    })
    expect(secretVars).toEqual({
      ansible_ssh_private_key: DEPLOY_KEY,
      nas_ssh_key: NAS_KEY,
    })
  })

  it("turns on Ansible's ssh-agent for the Mac play only", async () => {
    await deploy(configurationApi([windows, mac, windows]))

    expect(agentDuringPlays).toEqual([undefined, "auto", undefined])
    expect(process.env.ANSIBLE_SSH_AGENT).toBeUndefined()
  })

  it("puts back an ssh-agent setting of its own after the Mac play, also when the play fails", async () => {
    process.env.ANSIBLE_SSH_AGENT = "none"
    ;(runPlaybook as jest.Mock).mockRejectedValue(new Error("unreachable"))

    await expect(deploy(configurationApi([mac]))).rejects.toThrow("unreachable")

    expect(process.env.ANSIBLE_SSH_AGENT).toBe("none")
  })

  it("takes a key stored with real line breaks as it is", async () => {
    await deploy(
      configurationApi([mac], {
        "backup/nas/ssh-key/private": NAS_KEY,
        "backup/ssh-key/private": DEPLOY_KEY.trimEnd(),
      }),
    )

    const [, , , , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      ansible_ssh_private_key: DEPLOY_KEY,
      nas_ssh_key: NAS_KEY,
    })
  })

  it("does not read the deploy key without a Mac", async () => {
    const api = configurationApi([windows])

    await deploy(api)

    const read = (api.get as jest.Mock).mock.calls.map(([name]) => name)
    expect(read).not.toContain("backup/ssh-key/private")
  })

  it("stops before any play when the deploy key is not in OpenSSH format, without showing it", async () => {
    const failure = deploy(
      configurationApi([windows, mac], {
        "backup/ssh-key/private": stored(PEM_KEY),
      }),
    )

    await expect(failure).rejects.toThrow("OpenSSH format")
    await expect(failure).rejects.not.toThrow("PEMTESTNOTREAL")
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("stops before any play when the NAS key is empty", async () => {
    await expect(
      deploy(configurationApi([windows], { "backup/nas/ssh-key/private": "" })),
    ).rejects.toThrow("backup/nas/ssh-key/private is empty")
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("stops at a Windows backup without a password", async () => {
    await expect(
      deploy(configurationApi([{ ...windows, password: undefined }])),
    ).rejects.toThrow("requires a password")
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("leaves no file in the project holding a password or a key", async () => {
    await deploy(configurationApi([windows, mac]))

    for (const file of projectFiles()) {
      const text = fs.readFileSync(file, "utf8")
      for (const value of [PASSWORD, "NASTESTNOTREAL", "DEPLOYTESTNOTREAL"]) {
        expect({ file, holds: text.includes(value) }).toEqual({
          file,
          holds: false,
        })
      }
    }
  })
})
