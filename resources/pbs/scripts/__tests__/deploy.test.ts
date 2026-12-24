import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { execFile } from "child_process"
import fs from "fs"
import path from "path"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("child_process", () => ({ execFile: jest.fn() }))

type Callback = (
  error: Error | null,
  result?: { stdout: string; stderr: string },
) => void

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
  "truenas/ip": "10.2.0.20",
  "pve-next/host": "10.2.0.5",
  "pve-next/ssh-host-key":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFirstStandInHostKey",
  "pbs/ssh-host-key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsStandInHostKey",
  "pve-node-2/host": "10.2.0.6",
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

// pve-next's root key, as `cat /root/.ssh/id_rsa.pub` prints it: one RSA public key and a newline.
const CLUSTER_KEY =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7cluster0000000000000000000000000000000000 root@pve-next"
let clusterKeyOutput = `${CLUSTER_KEY}\n`
let sshCalls: { args: string[]; knownHosts: string }[] = []

beforeEach(() => {
  sshCalls = []
  clusterKeyOutput = `${CLUSTER_KEY}\n`
  delete process.env.PBS_ENABLE_NUT
  delete process.env.PBS_QDEVICE
  delete process.env.PVE_NODE
  // A stand-in op that answers only the read of Andrew's public key.
  ;(execFile as unknown as jest.Mock).mockImplementation(
    (file: string, args: string[], callback: Callback) =>
      file === "op" &&
      args.join(" ") === "read --no-newline op://Private/andrew-mbp/public key"
        ? callback(null, { stdout: ANDREW_KEY, stderr: "" })
        : file === "ssh" && args.includes("root@10.2.0.5")
          ? (sshCalls.push({
              args,
              knownHosts: fs.readFileSync(
                String(
                  args
                    .find((arg) => arg.startsWith("UserKnownHostsFile="))
                    ?.slice("UserKnownHostsFile=".length),
                ),
                "utf8",
              ),
            }),
            callback(null, { stdout: `${clusterKeyOutput}`, stderr: "" }))
          : callback(new Error(`unexpected ${file} ${args.join(" ")}`)),
  )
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
      pbs_qdevice_enabled: false,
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

  // Intent: HOO-529 part form-cluster. resources/pbs installs corosync-qnetd, opens TCP 5403 to both
  // nodes and authorizes the cluster root key, only when the captain asks for the third vote.
  it("hands the play both node addresses and pve-next's root key when PBS_QDEVICE=1", async () => {
    process.env.PBS_QDEVICE = "1"

    await deploy(configurationApi())

    const [, , vars, , secretVars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(vars).toMatchObject({
      pbs_qdevice_enabled: true,
      pbs_qdevice_nodes: ["10.2.0.5", "10.2.0.6"],
    })
    expect(secretVars.pbs_cluster_root_key).toBe(CLUSTER_KEY)
  })

  // Review choice "Pin three verified keys": pve-next's root key is read under strict checking against
  // the key saved in 1Password, and a blank saved key stops the deploy before any login.
  it("reads pve-next's cluster key only under its saved host key", async () => {
    process.env.PBS_QDEVICE = "1"

    await deploy(configurationApi())

    expect(sshCalls).toHaveLength(1)
    expect(sshCalls[0].args).toEqual(
      expect.arrayContaining([
        "StrictHostKeyChecking=yes",
        "GlobalKnownHostsFile=/dev/null",
      ]),
    )
    expect(sshCalls[0].knownHosts).toBe(
      "10.2.0.5 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFirstStandInHostKey\n",
    )
  })

  // Review finding peer-trust: the deploy hands the PBS VM its root password and the cluster key, so
  // under PBS_QDEVICE=1 it logs in only under the PBS VM's saved host key.
  it("logs in to the PBS VM only under its saved host key when PBS_QDEVICE=1", async () => {
    process.env.PBS_QDEVICE = "1"
    let pinned = ""
    ;(runPlaybook as jest.Mock).mockImplementation(async (_p, _h, vars) => {
      const file = /UserKnownHostsFile=(\S+)/.exec(
        vars.ansible_ssh_common_args,
      )![1]
      pinned = fs.readFileSync(file, "utf8")
    })

    await deploy(configurationApi())

    const [, , vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(vars.ansible_ssh_common_args).toContain("StrictHostKeyChecking=yes")
    expect(vars.ansible_ssh_common_args).toContain(
      "GlobalKnownHostsFile=/dev/null",
    )
    expect(vars.ansible_host_key_checking).toBe(true)
    expect(pinned).toBe(
      "10.2.0.50 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbsStandInHostKey\n",
    )
  })

  it("refuses a blank PBS host key before the PBS VM is contacted", async () => {
    process.env.PBS_QDEVICE = "1"

    await expect(
      deploy(
        Object.assign(configurationApi(), {
          get: jest.fn(async (name: string) =>
            name === "pbs/ssh-host-key" ? " " : values[name],
          ),
        }) as unknown as ConfigurationApi<Configuration>,
      ),
    ).rejects.toThrow(/pbs\/ssh-host-key/)
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("refuses a blank pve-next host key before logging in", async () => {
    process.env.PBS_QDEVICE = "1"

    await expect(
      deploy(
        Object.assign(configurationApi(), {
          get: jest.fn(async (name: string) =>
            name === "pve-next/ssh-host-key" ? " " : values[name],
          ),
        }) as unknown as ConfigurationApi<Configuration>,
      ),
    ).rejects.toThrow(/host key in 1Password/)
    expect(sshCalls).toEqual([])
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("refuses a PBS_QDEVICE value other than 1", async () => {
    process.env.PBS_QDEVICE = "revoke"
    await expect(deploy(configurationApi())).rejects.toThrow(/PBS_QDEVICE/)
  })

  it("reads the nodes of PVE_NODE instead of pve-node-2", async () => {
    process.env.PBS_QDEVICE = "1"
    process.env.PVE_NODE = "pve-node-3"

    await deploy(
      Object.assign(configurationApi(), {
        get: jest.fn(async (name: string) =>
          name === "pve-node-3/host" ? "10.2.0.7" : values[name],
        ),
      }) as unknown as ConfigurationApi<Configuration>,
    )

    const [, , vars] = (runPlaybook as jest.Mock).mock.calls[0]
    expect(vars.pbs_qdevice_nodes).toEqual(["10.2.0.5", "10.2.0.7"])
  })

  it("does not read the nodes or log in to pve-next without PBS_QDEVICE=1", async () => {
    const api = configurationApi()

    await deploy(api)

    expect(
      (api.get as jest.Mock).mock.calls.map(([name]) => name),
    ).not.toContain("pve-next/host")
    expect(execFile).not.toHaveBeenCalledWith(
      "ssh",
      expect.anything(),
      expect.anything(),
    )
  })

  it.each([
    ["no key", ""],
    ["two keys", `${CLUSTER_KEY}\n${CLUSTER_KEY}\n`],
    ["text that is not a key", "Permission denied\n"],
  ])("refuses a cluster root key of %s", async (_name, output) => {
    process.env.PBS_QDEVICE = "1"
    clusterKeyOutput = output

    await expect(deploy(configurationApi())).rejects.toThrow(
      /exactly one public key/,
    )
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("refuses two nodes at one address", async () => {
    process.env.PBS_QDEVICE = "1"

    await expect(
      deploy(
        Object.assign(configurationApi(), {
          get: jest.fn(async (name: string) =>
            name === "pve-node-2/host" ? "10.2.0.5" : values[name],
          ),
        }) as unknown as ConfigurationApi<Configuration>,
      ),
    ).rejects.toThrow(/address of pve-next/)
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
