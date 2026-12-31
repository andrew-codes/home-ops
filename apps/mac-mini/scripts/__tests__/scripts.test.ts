import {
  assertAccountName,
  assertIpv4,
  devtoolsGate,
  tailnetJoined,
  withHost,
  xcodeArchive,
} from "../host"
import { runPlaybook } from "../playbook"

jest.mock("../playbook", () => ({ runPlaybook: jest.fn() }))
jest.mock("../host", () => ({
  ...jest.requireActual("../host"),
  tailnetJoined: jest.fn().mockResolvedValue(true),
  withHost: jest.fn(),
}))

const api = {
  get: jest.fn().mockRejectedValue(new Error("no 1Password")),
} as any

describe("deploy and verify", () => {
  beforeEach(() => {
    jest.mocked(runPlaybook).mockClear()
    jest.mocked(withHost).mockImplementation(async (_api, _options, use) =>
      use({
        ip: "192.0.2.10",
        username: "admin",
        hostVars: { ansible_user: "admin", admin_username: "admin" },
        secretVars: {
          admin_ssh_public_keys: [
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop",
          ],
        },
      }),
    )
    jest.mocked(tailnetJoined).mockClear().mockResolvedValue(true)
  })

  // Intent: the captain's ask that the deploy joins the Mac to the tailnet, with the auth key read
  // from 1Password only while the Mac is not on the tailnet (HOO-981).
  it("reads the Tailscale auth key only while the Mac is not on the tailnet", async () => {
    const { default: deploy } = await import("../deploy")
    jest.mocked(tailnetJoined).mockResolvedValueOnce(false)
    await expect(deploy(api, {}, undefined)).rejects.toThrow()
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining("tailscale"))
  })

  // Intent: the captain's brief, "Ask the captain for andrew's password through the app's
  // Secrets and never see it": it reaches the play only among runPlaybook's secrets, as sudo's
  // password and the update's.
  it("hands the admin password to the play as a secret variable and never as a plain one", async () => {
    const { default: deploy } = await import("../deploy")
    await deploy(api, {}, "correct horse battery staple")
    const [, ip, vars, secrets] = jest.mocked(runPlaybook).mock.calls[0]
    expect(ip).toBe("192.0.2.10")
    expect(JSON.stringify(vars)).not.toContain("correct horse")
    expect(secrets).toMatchObject({
      ansible_become_password: "correct horse battery staple",
      admin_password: "correct horse battery staple",
    })
  })

  // Intent: "safe to run again": after the first deploy there is no password, and deploy still runs.
  it("runs the deploy with no password at all", async () => {
    const { default: deploy } = await import("../deploy")
    await deploy(api, {}, undefined)
    const [playbook, , , secrets] = jest.mocked(runPlaybook).mock.calls[0]
    expect(playbook).toMatch(/deploy\.yml$/)
    expect(Object.keys(secrets)).toEqual(["admin_ssh_public_keys"])
  })

  // HOO-1069, HOO-1160 and HOO-1600: send one named part to the narrow play without the full deploy's credentials.
  it.each(["op", "crew-tools", "unreal-tools"])(
    "runs only the named %s part over the existing SSH connection",
    async (part) => {
      const { default: deployPart } = await import("../deploy-part")
      await deployPart(api, undefined, { part })
      expect(withHost).toHaveBeenCalledWith(
        api,
        { part },
        expect.any(Function),
        { knownHostOnly: true },
      )
      expect(runPlaybook).toHaveBeenCalledTimes(1)
      expect(runPlaybook).toHaveBeenCalledWith(
        expect.stringMatching(/deployment\/part\.yml$/),
        "192.0.2.10",
        expect.objectContaining({ mac_mini_part: part }),
        {},
      )
      expect(tailnetJoined).not.toHaveBeenCalled()
    },
  )

  // HOO-1600: "take the .xip path as an input", in the part and in the full deploy that runs the same part.
  it("hands the Xcode archive's path to the play, and refuses a bad one before it connects", async () => {
    const { default: deploy } = await import("../deploy")
    const { default: deployPart } = await import("../deploy-part")
    const part = "unreal-tools"
    const xcodeXip = "/Users/admin/Xcode_27.3.xip"
    await deployPart(api, undefined, { part, xcodeXip })
    await deploy(api, { xcodeXip }, undefined)
    expect(
      jest.mocked(runPlaybook).mock.calls.map((call) => call[2].xcode_xip),
    ).toEqual([xcodeXip, xcodeXip])
    jest.mocked(withHost).mockClear()
    const bad = { part, xcodeXip: "Xcode.xip" }
    await expect(deployPart(api, undefined, bad)).rejects.toThrow(/xcodeXip/)
    await expect(deploy(api, bad, undefined)).rejects.toThrow(/xcodeXip/)
    expect(withHost).not.toHaveBeenCalled()
  })

  // HOO-1160: a part needs no admin password, and one in its environment would reach every program it starts.
  it("refuses to deploy a part with a password in its environment", async () => {
    process.env.MAC_RUNNER_PASSWORD = "never used by deploy-part"
    try {
      const { default: deployPart } = await import("../deploy-part")
      await expect(
        deployPart(api, undefined, { part: "crew-tools" }),
      ).rejects.toThrow(/uses no password/)
    } finally {
      delete process.env.MAC_RUNNER_PASSWORD
    }
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it.each([undefined, "../macos-update", "deploy", "op,macos-update"])(
    "rejects an unregistered or compound part %j",
    async (part) => {
      const { default: deployPart } = await import("../deploy-part")
      await expect(deployPart(api, undefined, { part })).rejects.toThrow(
        "Choose one Mac mini deploy part",
      )
      expect(runPlaybook).not.toHaveBeenCalled()
    },
  )

  // Intent: "verify prints PASS for every item": devtools is read from the Mac even after a deploy with --devtools=false.
  it("does not let verify skip devtools", async () => {
    const { default: verify } = await import("../verify")
    await verify(api, undefined, { devtools: false })
    expect(jest.mocked(runPlaybook).mock.calls[0][2]).not.toHaveProperty(
      "devtools_enabled",
    )
  })

  // Intent: verify "uses no password", and one in its environment would reach every program it starts.
  it("refuses to run verify with a password in its environment", async () => {
    process.env.MAC_RUNNER_PASSWORD = "never used by verify"
    try {
      const { default: verify } = await import("../verify")
      await expect(verify(api, undefined, {})).rejects.toThrow(
        /uses no password/,
      )
    } finally {
      delete process.env.MAC_RUNNER_PASSWORD
    }
    expect(runPlaybook).not.toHaveBeenCalled()
  })
})

describe("what may reach a command line or a file name", () => {
  // Intent: the account name goes into a home folder path and a sudoers line, so one that is not
  // a plain macOS account name must stop the run before it changes anything.
  it.each(["andrew", "backroom-ci", "_svc"])(
    "accepts the account name %s",
    (name) => {
      expect(assertAccountName(name, "account")).toBe(name)
    },
  )
  it.each([
    "",
    "Andrew",
    "a b",
    "a;rm -rf /",
    "a\nb ALL=(ALL) NOPASSWD:ALL",
    "a$(id)",
    "../x",
  ])("refuses the account name %j", (name) => {
    expect(() => assertAccountName(name, "account")).toThrow()
  })
  it.each(["192.0.2.10", "192.0.2.1"])("accepts the address %s", (ip) => {
    expect(assertIpv4(ip)).toBe(ip)
  })
  it.each(["", "mac.local", "192.0.2", "192.0.2.256", "192.0.2.1; id", "::1"])(
    "refuses the address %j",
    (ip) => {
      expect(() => assertIpv4(ip)).toThrow()
    },
  )
  // The path goes into Ansible's templates and into a shell command on the Mac.
  it.each([
    "~/Xcode.xip",
    "/Users/admin/Xcode.app",
    "/Users/admin/my Xcode.xip",
    "/Users/admin/{{ x }}.xip",
    "/tmp/$(id).xip",
    "/tmp/a.xip\n",
    "",
    true,
  ])("refuses the archive path %j", (xcodeXip) => {
    expect(() => xcodeArchive({ xcodeXip })).toThrow(/full path on the Mac/)
  })
  it("turns --devtools=false into the play's switch", () => {
    expect(devtoolsGate({ devtools: false })).toEqual({
      devtools_enabled: false,
    })
    expect(devtoolsGate({})).toEqual({})
  })
})
