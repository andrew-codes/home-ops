import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { runPlaybook } from "../playbook"
import { withHost } from "../host"

jest.mock("../playbook", () => ({ runPlaybook: jest.fn() }))
jest.mock("../host", () => ({
  ...jest.requireActual("../host"),
  withHost: jest.fn(async (_api, _options, use) =>
    use({ ip: "192.0.2.10", hostVars: { admin_username: "admin" } }),
  ),
}))

const api = { get: jest.fn() } as any

beforeEach(() => {
  jest.mocked(runPlaybook).mockClear()
  jest.mocked(withHost).mockReset()
  jest.mocked(withHost).mockImplementation(async (_api, _options, use) =>
    use({
      ip: "192.0.2.10",
      username: "admin",
      hostVars: { admin_username: "admin" },
      secretVars: {},
    }),
  )
  api.get.mockReset()
  api.get.mockResolvedValue("git/design-project.git")
})

describe("repository deploy entry", () => {
  it("selects only the verification part with the approved pin", async () => {
    const { default: run } = await import("../deploy-part")
    await run(api, undefined, {
      part: "verify-repository",
      windowsHost: "192.0.2.20",
      windowsUser: "repoaccess",
    })
    expect(runPlaybook).toHaveBeenCalledWith(
      expect.stringMatching(/deployment\/part\.yml$/),
      "192.0.2.10",
      expect.objectContaining({
        mac_mini_part: "verify-repository",
        repository_windows_host: "192.0.2.20",
        repository_windows_user: "repoaccess",
        repository_host_fingerprint:
          "SHA256:7MDa3tsE+51YHgDiBAerrg8NnAFTRuasQ5ZBSgKDDAc",
      }),
      { repository_path: "git/design-project.git" },
    )
    expect(withHost).toHaveBeenCalledWith(
      api,
      expect.objectContaining({ part: "verify-repository" }),
      expect.any(Function),
      { knownHostOnly: true },
    )
    expect(api.get).toHaveBeenCalledWith("windows-dev/repository-path")
  })

  it.each([
    "git/../other.git",
    "git/*.git",
    "git/example.git\n[include]",
    "other/example.git",
  ])(
    "refuses an unsafe private repository path before connecting",
    async (value) => {
      api.get.mockResolvedValue(value)
      const { default: run } = await import("../deploy-part")
      await expect(
        run(api, undefined, {
          part: "verify-repository",
          windowsHost: "192.0.2.20",
          windowsUser: "repoaccess",
        }),
      ).rejects.toThrow("not a valid Git repository path")
      expect(withHost).not.toHaveBeenCalled()
    },
  )

  it("refuses a different Windows host key before connecting to the Mac", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mac-host-input-"))
    try {
      mkdirSync(path.join(root, "keys"))
      const paths = ["saved", "windows"].map((name) =>
        path.join(root, "keys", name),
      )
      for (const file of paths) {
        const result = spawnSync("ssh-keygen", [
          "-q",
          "-t",
          "ed25519",
          "-N",
          "",
          "-f",
          file,
        ])
        expect(result.status).toBe(0)
      }
      const saved = path.join(root, "saved-known-hosts")
      writeFileSync(
        saved,
        `192.0.2.20 ${readFileSync(`${paths[0]}.pub`, "utf8")}`,
      )
      const { default: run } = await import("../deploy-part")
      await expect(
        run(api, undefined, {
          part: "repository",
          windowsHost: "192.0.2.20",
          windowsUser: "repoaccess",
          savedHostKeyFile: saved,
          windowsHostKeyFile: `${paths[1]}.pub`,
        }),
      ).rejects.toThrow("do not match")
      expect(withHost).not.toHaveBeenCalled()
      expect(runPlaybook).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
