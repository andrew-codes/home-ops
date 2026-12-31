import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { readFileSync } from "fs"
import path from "path"
import deployQdevice from "../deploy-qdevice"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))

const PASSWORD = `login pa$$word 'q"{{ 7*7 }}`
// Disposable keys made with ssh-keygen; the private halves were discarded.
const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto"

const saved: Record<string, string> = {
  "pbs/ip": "10.2.0.50",
  "pbs/username": "admin",
  "pbs/password": PASSWORD,
  "pbs/ssh-host-key": `${HOST_KEY} root@pbs`,
  "pve-next/host": "10.2.0.5",
  "pve-node-2/host": "10.2.0.6",
  "pve-node-3/host": "10.2.0.7",
}

const configurationApi = (changed: Record<string, string> = {}) => {
  const values = { ...saved, ...changed }
  return {
    get: jest.fn(async (name: string) => {
      if (values[name] === undefined) throw new Error(`item ${name} not found`)
      return values[name]
    }),
  } as unknown as ConfigurationApi<Configuration>
}

const call = () => (runPlaybook as jest.Mock).mock.calls[0]

beforeEach(() => {
  delete process.env.PVE_NODE
  ;(runPlaybook as jest.Mock).mockReset()
})

describe("deploy-qdevice", () => {
  it("runs only the vote's playbook, open to the addresses of the two nodes", async () => {
    await deployQdevice(configurationApi())

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars] = call()
    expect(playbook).toBe(path.join(__dirname, "..", "qdevice.yml"))
    expect(hosts).toEqual([
      { machine: "pbs", address: "10.2.0.50", hostKey: HOST_KEY },
    ])
    expect(vars).toMatchObject({
      ansible_user: "admin",
      pbs_qdevice_nodes: ["10.2.0.5", "10.2.0.6"],
    })
  })

  it("opens the port to the node PVE_NODE names instead of the second one", async () => {
    process.env.PVE_NODE = "pve-node-3"

    await deployQdevice(configurationApi())

    expect(call()[2].pbs_qdevice_nodes).toEqual(["10.2.0.5", "10.2.0.7"])
  })

  it("logs in under the saved host key only, with the password as a secret variable", async () => {
    // The file of accepted host keys is there only while the playbook runs.
    let accepted = ""
    ;(runPlaybook as jest.Mock).mockImplementation(async (_, __, vars) => {
      const file = /UserKnownHostsFile=(\S+)/.exec(vars.ansible_ssh_common_args)
      accepted = readFileSync(file?.[1] ?? "", "utf8").trim()
    })

    await deployQdevice(configurationApi())

    const [, , vars, , secretVars] = call()
    expect(accepted.split(" ").slice(1, 3).join(" ")).toBe(HOST_KEY)
    expect(accepted).not.toContain("\n")
    expect(vars.ansible_ssh_common_args).toContain("StrictHostKeyChecking=yes")
    expect(vars.ansible_ssh_common_args).toContain("PubkeyAuthentication=no")
    expect(vars.ansible_ssh_password_mechanism).toBe("sshpass")
    expect(secretVars).toEqual({ ansible_password: PASSWORD })
    expect(JSON.stringify(vars)).not.toContain(PASSWORD)
  })

  it.each([
    ["a blank saved host key", { "pbs/ssh-host-key": " " }],
    ["a saved host key that is not a key", { "pbs/ssh-host-key": "SHA256:x" }],
    ["a node saved by name", { "pve-node-2/host": "node.example" }],
    ["two nodes with one address", { "pve-node-2/host": "10.2.0.5" }],
  ])("refuses %s before it reads the password", async (_, changed) => {
    const api = configurationApi(changed as Record<string, string>)

    await expect(deployQdevice(api)).rejects.toThrow(/1Password/)

    expect(runPlaybook).not.toHaveBeenCalled()
    expect(api.get).not.toHaveBeenCalledWith("pbs/password")
  })
})
