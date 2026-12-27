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
// A second disposable key made with ssh-keygen; the private half was discarded.
const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEmQlTo2aMr8BjiMuJfbIkQj6AT4cPdFHHmSDpnMFHcU"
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
  "pbs/ssh-host-key": `${HOST_KEY} root@pbs`,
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
  delete process.env.PBS_REQUIRE_HOST_KEY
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

  const withField = (field: string, value: string) => {
    const api = configurationApi()
    ;(api.get as jest.Mock).mockImplementation(async (name: string) =>
      name === field ? value : values[name],
    )
    return api
  }

  // Intent: the play writes to the machine before it installs the key, so a field that is not one usable
  // public key stops the deploy first (reviews of 55c7ec002 and 265d850c2, pbs-public-key-preflight).
  const KEY_DATA = ANDREW_KEY.split(" ")[1]!
  it.each([
    ["empty", "", "holds no public key"],
    ["a fingerprint", "SHA256:abc", "not an OpenSSH public key"],
    [
      "two lines of keys",
      `${ANDREW_KEY}\n${HOST_KEY}`,
      "more than one public key",
    ],
    [
      "two keys folded onto a line",
      `${ANDREW_KEY} ${HOST_KEY}`,
      "run together",
    ],
    [
      "a key of another type than it names",
      HOST_KEY.replace("ssh-ed25519", "ssh-rsa"),
      "not an OpenSSH public key",
    ],
    [
      "a key with its data cut short",
      `ssh-ed25519 ${KEY_DATA.slice(0, 40)}`,
      "not an OpenSSH public key",
    ],
  ])(
    "stops before the play when the saved public key is %s",
    async (_case, key, why) => {
      const failed = deploy(withField("andrew-mbp/public-key", key))

      await expect(failed).rejects.toThrow("andrew-mbp/public-key")
      await expect(failed).rejects.toThrow(why)
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // Intent: the phone route has nobody at a terminal, so the password goes only to the machine holding
  // the saved host key (review of 55c7ec002, pbs-unverified-host). The refusal itself, against a real
  // sshd, is tested with withPinnedPasswordLogin in @ha/ssh-public-keys.
  it("logs in only to the saved host key when PBS_REQUIRE_HOST_KEY=1", async () => {
    process.env.PBS_REQUIRE_HOST_KEY = "1"
    let knownHosts = ""
    ;(runPlaybook as jest.Mock).mockImplementationOnce(
      async (_playbook, _hosts, vars) => {
        const file = /UserKnownHostsFile=(\S+)/.exec(
          vars.ansible_ssh_common_args,
        )![1]!
        knownHosts = fs.readFileSync(file, "utf8")
      },
    )

    await deploy(configurationApi())

    const [, , vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(knownHosts).toBe(`10.2.0.50 ${HOST_KEY}\n`)
    expect(vars.ansible_ssh_common_args).toContain("StrictHostKeyChecking=yes")
    expect(vars).toMatchObject({
      ansible_host_key_checking: "true",
      ansible_ssh_password_mechanism: "sshpass",
      ansible_user: "root",
      // Nothing the phone job starts may outlive it (review of 265d850c2, pbs-control-master-lifetime).
      ansible_ssh_args:
        "-F /dev/null -C -o ControlMaster=no -o ControlPath=none",
    })
  })

  it.each([
    ["blank", " "],
    ["not a key", "SHA256:x"],
  ])(
    "stops before the play when the required host key is %s",
    async (_case, key) => {
      process.env.PBS_REQUIRE_HOST_KEY = "1"

      await expect(deploy(withField("pbs/ssh-host-key", key))).rejects.toThrow(
        "pbs/ssh-host-key",
      )

      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // Intent: the phone job's list entry names the vault fields the deploy may load, so the job answers
  // for exactly what the deploy reads.
  it("reads exactly the fields its phone job names", async () => {
    const { reads, inputReads, env } = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "../../../../scripts/bin/home-ops-jobs.json"),
        "utf8",
      ),
    )["pbs:deploy"]
    process.env.PBS_ENABLE_NUT = "1"
    Object.assign(process.env, env)
    const api = configurationApi()

    await deploy(api)

    const read = (api.get as jest.Mock).mock.calls.map(([name]) =>
      toOnePasswordReference(name, "home-ops"),
    )
    expect(read.sort()).toEqual([...reads, ...inputReads["1"]].sort())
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
