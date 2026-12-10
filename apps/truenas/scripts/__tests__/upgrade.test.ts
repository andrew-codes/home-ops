import path from "path"
import { runPlaybook } from "@ha/ansible"
import run from "../upgrade"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))

const values: Record<string, string> = {
  "truenas/ip": "10.5.90.74",
  "truenas/username": "admin",
  "truenas/health-dir": "/mnt/tank/health/",
}
const configurationApi = {
  get: jest.fn(async (key: string) => values[key]),
} as any

describe("upgrade script", () => {
  beforeEach(() => {
    configurationApi.get.mockImplementation(async (key: string) => values[key])
  })

  test.each(["check", "upgrade"])(
    "runs the playbook in %s mode",
    async (mode) => {
      await run(configurationApi, undefined, { mode })

      expect(runPlaybook).toHaveBeenCalledWith(
        path.join(__dirname, "..", "..", "src", "upgrade", "index.yml"),
        ["10.5.90.74"],
        {
          ansible_user: "admin",
          truenas_upgrade_mode: mode,
          truenas_upgrade_backup_dir: "/mnt/tank/health/upgrade-backups",
        },
      )
    },
  )

  test("defaults to check mode", async () => {
    await run(configurationApi)

    expect(runPlaybook).toHaveBeenCalledWith(
      expect.any(String),
      ["10.5.90.74"],
      expect.objectContaining({ truenas_upgrade_mode: "check" }),
    )
  })

  test("rejects an unknown mode without running the playbook", async () => {
    await expect(
      run(configurationApi, undefined, { mode: "destroy" }),
    ).rejects.toThrow('Unknown mode "destroy"')
    expect(runPlaybook).not.toHaveBeenCalled()
  })
})
