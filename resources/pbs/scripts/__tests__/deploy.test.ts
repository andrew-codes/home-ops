import { runPlaybook } from "@ha/ansible"
import { toOnePasswordReference } from "@ha/configuration-1password"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import fs from "fs"
import path from "path"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))

const PASSWORD = `login pa$$word 'q"$(touch x){{ 7*7 }}`
const BACKUP_PASSWORD = `backup pa$$word 'q"{{ 7*7 }}`
const NUT_PASSWORD = `nut pa$$word 'q"{{ 7*7 }}`
// A disposable key made with ssh-keygen; the private half was discarded.
const ANDREW_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's laptop {{ x }}"
const SECRETS = [PASSWORD, BACKUP_PASSWORD, NUT_PASSWORD, ANDREW_KEY]

const values: Record<string, string> = {
  "pbs/ip": "10.2.0.50",
  "pbs/username": "root",
  "pbs/password": PASSWORD,
  "pbs/backup-username": "backup",
  "pbs/backup-password": BACKUP_PASSWORD,
  "k8s/ip": "10.2.0.10",
  "andrew-mbp/public-key": ANDREW_KEY,
  "truenas/ip": "10.2.0.20",
  "nut/monitor-username": "monitor",
  "nut/monitor-password": NUT_PASSWORD,
}

const configurationApi = () =>
  ({
    get: jest.fn(async (name: string) => {
      const value = values[name]
      if (value === undefined) {
        throw new Error(`item ${name} not found`)
      }
      return value
    }),
  }) as unknown as ConfigurationApi<Configuration>

beforeEach(() => {
  delete process.env.PBS_ENABLE_NUT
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
  it("runs the playbook on the PBS host, logging in with its password through sshpass", async () => {
    await deploy(configurationApi())

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars, privateKey] = (runPlaybook as jest.Mock).mock
      .calls[0]
    expect(playbook).toBe(path.join(__dirname, "..", "deploy.yml"))
    expect(hosts).toEqual(["10.2.0.50"])
    expect(privateKey).toBeUndefined()
    expect(vars).toEqual({
      ansible_user: "root",
      ansible_ssh_common_args:
        "-o PreferredAuthentications=password -o PubkeyAuthentication=no",
      ansible_ssh_password_mechanism: "sshpass",
      pbs_backup_username: "backup",
      observability_host: "10.2.0.10",
      pbs_nut_enabled: false,
    })
  })

  it("hands the passwords and Andrew's key to the play only as secret variables", async () => {
    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(secretVars).toEqual({
      ansible_password: PASSWORD,
      pbs_backup_password: BACKUP_PASSWORD,
      andrew_ssh_public_key: ANDREW_KEY,
    })
    for (const secret of SECRETS) {
      expect(JSON.stringify(vars)).not.toContain(secret)
    }
  })

  // Intent: the deploy runs from the phone, whose service account reads home-ops and not Private.
  it("stops before the play when the saved public key is empty", async () => {
    const api = configurationApi()
    ;(api.get as jest.Mock).mockImplementation(async (name: string) =>
      name === "andrew-mbp/public-key" ? "" : values[name],
    )

    await expect(deploy(api)).rejects.toThrow("andrew-mbp/public-key")

    expect(runPlaybook).not.toHaveBeenCalled()
  })

  // Intent: the phone job's list entry names the vault fields the deploy may load, so the job answers
  // for exactly what the deploy reads.
  it("reads exactly the fields its phone job names", async () => {
    process.env.PBS_ENABLE_NUT = "1"
    const api = configurationApi()

    await deploy(api)

    const { reads, optionalReads } = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "../../../../scripts/bin/home-ops-jobs.json"),
        "utf8",
      ),
    )["pbs:deploy"]
    const read = (api.get as jest.Mock).mock.calls.map(([name]) =>
      toOnePasswordReference(name, "home-ops"),
    )
    expect(read.sort()).toEqual([...reads, ...optionalReads].sort())
  })

  it("adds the NUT server and account when PBS_ENABLE_NUT=1, its password as a secret variable", async () => {
    process.env.PBS_ENABLE_NUT = "1"

    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(vars).toMatchObject({
      pbs_nut_enabled: true,
      nut_server_host: "10.2.0.20",
      nut_monitor_username: "monitor",
    })
    expect(secretVars.nut_monitor_password).toBe(NUT_PASSWORD)
    expect(JSON.stringify(vars)).not.toContain(NUT_PASSWORD)
  })

  it("does not read the NUT account without PBS_ENABLE_NUT=1", async () => {
    const api = configurationApi()

    await deploy(api)

    const read = (api.get as jest.Mock).mock.calls.map(([name]) => name)
    expect(read).not.toContain("nut/monitor-password")
  })

  it("leaves no file in the project holding a password or the key", async () => {
    process.env.PBS_ENABLE_NUT = "1"

    await deploy(configurationApi())

    for (const file of projectFiles()) {
      const text = fs.readFileSync(file, "utf8")
      for (const secret of SECRETS) {
        expect({ file, holds: text.includes(secret) }).toEqual({
          file,
          holds: false,
        })
      }
    }
  })
})
