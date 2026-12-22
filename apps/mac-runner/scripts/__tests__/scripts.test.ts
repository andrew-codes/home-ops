import { runPlaybook } from "@ha/ansible"
import { optionalPassword } from "../config"
import { assertAccountName, assertIpv4, devtoolsGate } from "../host"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("../host", () => ({
  ...jest.requireActual("../host"),
  withHost: async (_api: unknown, _options: unknown, use: any) =>
    use({
      ip: "192.0.2.10",
      username: "admin",
      hostVars: { ansible_user: "admin", admin_username: "admin" },
      secretVars: { admin_ssh_public_keys: [{ __ansible_unsafe: "ssh-ed25519 AAAA" }] },
    }),
}))

const api = { get: jest.fn().mockRejectedValue(new Error("no 1Password")) } as any

describe("deploy and verify", () => {
  beforeEach(() => jest.mocked(runPlaybook).mockClear())

  // Intent: the captain's brief, "Ask the captain for andrew's password through the app's
  // Secrets and never see it", so it may reach the play only through ansible-playbook's environment.
  it("hands the admin password to the play as a secret variable and never as a plain one", async () => {
    process.env.MAC_RUNNER_PASSWORD = "correct horse battery staple"
    try {
      const { default: deploy } = await import("../deploy")
      await deploy(api, undefined, {})
    } finally {
      delete process.env.MAC_RUNNER_PASSWORD
    }
    const [, , vars, , secretVars] = jest.mocked(runPlaybook).mock.calls[0]
    expect(JSON.stringify(vars)).not.toContain("correct horse")
    expect(secretVars).toMatchObject({
      ansible_become_password: "correct horse battery staple",
      admin_password: "correct horse battery staple",
    })
  })

  // Intent: verify "uses no password": it must still run when none is available.
  it("runs verify with no password at all", async () => {
    process.env.MAC_RUNNER_PASSWORD = "never used by verify"
    try {
      const { default: verify } = await import("../verify")
      await verify(api, undefined, {})
    } finally {
      delete process.env.MAC_RUNNER_PASSWORD
    }
    const [playbook, , vars, , secretVars] = jest.mocked(runPlaybook).mock.calls[0]
    expect(playbook).toMatch(/verify\.yml$/)
    expect(JSON.stringify([vars, secretVars])).not.toContain("never used by verify")
  })
})

describe("optionalPassword", () => {
  // Intent: "safe to run again": after the first deploy there is no password, and deploy still runs.
  it("is undefined when neither the environment nor 1Password has one", async () => {
    await expect(optionalPassword(api, {})).resolves.toBeUndefined()
  })

  it("prefers the environment over 1Password", async () => {
    const withValue = { get: jest.fn().mockResolvedValue("from 1Password") } as any
    await expect(
      optionalPassword(withValue, { MAC_RUNNER_PASSWORD: "from Secrets" }),
    ).resolves.toBe("from Secrets")
    expect(withValue.get).not.toHaveBeenCalled()
  })
})

describe("what may reach a command line or a file name", () => {
  // Intent: the account name goes into a home folder path and a sudoers line, so one that is not
  // a plain macOS account name must stop the run before it changes anything.
  it.each(["andrew", "backroom-ci", "_svc"])("accepts the account name %s", (name) => {
    expect(assertAccountName(name, "account")).toBe(name)
  })
  it.each(["", "Andrew", "a b", "a;rm -rf /", "a\nb ALL=(ALL) NOPASSWD:ALL", "a$(id)", "../x"])(
    "refuses the account name %j",
    (name) => {
      expect(() => assertAccountName(name, "account")).toThrow()
    },
  )
  it.each(["10.6.241.69", "192.0.2.1"])("accepts the address %s", (ip) => {
    expect(assertIpv4(ip)).toBe(ip)
  })
  it.each(["", "mac.local", "10.6.241", "10.6.241.256", "10.6.241.1; id", "::1"])(
    "refuses the address %j",
    (ip) => {
      expect(() => assertIpv4(ip)).toThrow()
    },
  )
  it("turns --devtools=false into the play's switch", () => {
    expect(devtoolsGate({ devtools: false })).toEqual({ devtools_enabled: false })
    expect(devtoolsGate({})).toEqual({})
  })
})
