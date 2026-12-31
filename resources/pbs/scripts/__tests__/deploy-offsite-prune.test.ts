import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import path from "path"
import deployOffsitePrune from "../deploy-offsite-prune"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))

// A disposable key made with ssh-keygen; the private half was discarded.
const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto"
const saved: Record<string, string> = {
  "pbs/ip": "10.2.0.50",
  "pbs/username": "admin",
  "pbs/password": "login pa$$word",
  "pbs/ssh-host-key": `${HOST_KEY} root@pbs`,
}

const configurationApi = () =>
  ({
    get: jest.fn(async (name: string) => saved[name]),
  }) as unknown as ConfigurationApi<Configuration>

beforeEach(() => {
  delete process.env.PBS_CHECK
  ;(runPlaybook as jest.Mock).mockReset()
})

// The task's goal: a narrow command with a check mode.
describe("deploy-offsite-prune", () => {
  it.each([
    [undefined, false],
    ["0", false],
    ["1", true],
  ])(
    "runs only the offsite prune playbook, with PBS_CHECK=%s as check %s",
    async (value, check) => {
      if (value !== undefined) process.env.PBS_CHECK = value

      await deployOffsitePrune(configurationApi())

      expect(runPlaybook).toHaveBeenCalledTimes(1)
      const [playbook, hosts, vars, , secretVars] = (runPlaybook as jest.Mock)
        .mock.calls[0]
      expect(playbook).toBe(path.join(__dirname, "..", "offsite-prune.yml"))
      expect(hosts).toEqual([
        { machine: "pbs", address: "10.2.0.50", hostKey: HOST_KEY },
      ])
      expect(vars.pbs_offsite_prune_check).toBe(check)
      expect(vars.ansible_ssh_common_args).toContain(
        "StrictHostKeyChecking=yes",
      )
      expect(secretVars).toEqual({ ansible_password: saved["pbs/password"] })
    },
  )

  // An empty value is what a shell expansion that failed leaves.
  it.each(["true", ""])(
    "refuses PBS_CHECK=%j before it reads anything",
    async (value) => {
      process.env.PBS_CHECK = value
      const api = configurationApi()

      await expect(deployOffsitePrune(api)).rejects.toThrow(/PBS_CHECK/)

      expect(api.get).not.toHaveBeenCalled()
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )
})
