// Intent (the task's goal): a requesting computer gets one way in. The text of
// its public key, which it makes itself, must not run anything on the computer
// that deploys.
import { runPlaybook } from "@ha/ansible"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import deploy from "../deploy"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("../vm", () => ({
  ...jest.requireActual("../vm"),
  runnerEnabled: true,
  assertEnabled: () => {},
}))

const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"

const configuration = (firstmateKey: string) => ({
  get: async (name: string) =>
    ({
      "ops-runner/ip": "10.1.2.3",
      "ops-runner/ssh-host-key": standInHostKey("ops-runner"),
      "ops-runner/username": "admin",
      "ops-runner/ssh-sources": "10.0.0.0/8",
      "proxmox/nameserver": "10.0.0.1",
      "ops-runner/firstmate-key": firstmateKey,
    })[name] ?? "",
})

beforeEach(() => jest.mocked(runPlaybook).mockClear())

test("a key comment with shell and template text is handed over as data only", async () => {
  const key = `${KEY} x' $(touch owned) {{ 7 * 7 }}`

  await deploy(configuration(key) as never)

  const [, hosts, vars, , secretVars] = jest.mocked(runPlaybook).mock.calls[0]
  expect(hosts).toEqual([
    {
      machine: "ops-runner",
      address: "10.1.2.3",
      hostKey: standInHostKey("ops-runner"),
    },
  ])
  expect(JSON.stringify(vars)).not.toContain("touch owned")
  expect(secretVars).toEqual({
    ops_runner_requesters: [
      { id: "firstmate", key: { __ansible_unsafe: key } },
    ],
  })
})

test.each([
  ["two keys", `${KEY} one\n${KEY.replace("OMqq", "OMqr")} two`],
  ["a line that is no key", `command="id" ${KEY}`],
])("a field holding %s stops the deploy", async (_name, value) => {
  await expect(deploy(configuration(value) as never)).rejects.toThrow()
  expect(runPlaybook).not.toHaveBeenCalled()
})
