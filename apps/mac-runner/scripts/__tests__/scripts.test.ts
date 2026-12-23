import { runPlaybook } from "@ha/ansible"
import { takePassword } from "../config"
import { assertAccountName, assertIpv4, devtoolsGate } from "../host"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
// What MAC_RUNNER_PASSWORD held each time withHost, the first step that starts programs, began.
const mockPasswordAtHost: Array<string | undefined> = []
jest.mock("../host", () => ({
  ...jest.requireActual("../host"),
  withHost: async (_api: unknown, _options: unknown, use: any) => {
    mockPasswordAtHost.push(process.env.MAC_RUNNER_PASSWORD)
    return use({
      ip: "192.0.2.10",
      username: "admin",
      hostVars: { ansible_user: "admin", admin_username: "admin" },
      secretVars: { admin_ssh_public_keys: [{ __ansible_unsafe: "ssh-ed25519 AAAA" }] },
    })
  },
}))

const api = { get: jest.fn().mockRejectedValue(new Error("no 1Password")) } as any

describe("deploy and verify", () => {
  beforeEach(() => {
    jest.mocked(runPlaybook).mockClear()
    mockPasswordAtHost.length = 0
  })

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

  // Intent: the password goes to ansible-playbook alone (the deploy's review): op, ssh, its
  // master and the key tools that withHost starts must not inherit it.
  it.each(["deploy", "verify"])(
    "%s takes the password out of its environment before it starts any program",
    async (name) => {
      process.env.MAC_RUNNER_PASSWORD = "correct horse battery staple"
      try {
        const { default: run } = await import(`../${name}`)
        await run(api, undefined, {})
        expect(mockPasswordAtHost).toEqual([undefined])
        expect(process.env.MAC_RUNNER_PASSWORD).toBeUndefined()
      } finally {
        delete process.env.MAC_RUNNER_PASSWORD
      }
    },
  )

  // Intent: the deploy sends the admin password over SSH, so a Mac whose host key changed is refused.
  it.each(["deploy", "verify"])("%s keeps ssh's host key check on", async (name) => {
    const { default: run } = await import(`../${name}`)
    await run(api, undefined, {})
    expect(jest.mocked(runPlaybook).mock.calls[0][5]).toEqual({ strictHostKeys: true })
  })

  // Intent: "verify prints PASS for every item": devtools is read from the Mac even after a deploy with --devtools=false.
  it("does not let verify skip devtools", async () => {
    const { default: verify } = await import("../verify")
    await verify(api, undefined, { devtools: false })
    expect(jest.mocked(runPlaybook).mock.calls[0][2]).not.toHaveProperty("devtools_enabled")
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

describe("takePassword", () => {
  // Intent: "safe to run again": after the first deploy there is no password, and deploy still runs.
  it("is undefined when the app's Secrets handed over none", () => {
    expect(takePassword({})).toBeUndefined()
    expect(takePassword({ MAC_RUNNER_PASSWORD: "" })).toBeUndefined()
  })

  // Intent: the captain asked for the password through the app's Secrets, never 1Password.
  it("reads only the environment the app's Secrets fills, and takes it out of it", () => {
    const environment: NodeJS.ProcessEnv = { MAC_RUNNER_PASSWORD: "from Secrets" }
    expect(takePassword(environment)).toBe("from Secrets")
    expect(environment).toEqual({})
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
  it.each(["192.0.2.10", "192.0.2.1"])("accepts the address %s", (ip) => {
    expect(assertIpv4(ip)).toBe(ip)
  })
  it.each(["", "mac.local", "192.0.2", "192.0.2.256", "192.0.2.1; id", "::1"])(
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
