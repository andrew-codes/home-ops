import { runPlaybook } from "@ha/ansible"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"

import run from "../license-backup"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))

const items: Record<string, string> = {
  "truenas/ip": "192.0.2.5",
  "truenas/ssh-host-key": standInHostKey("truenas"),
  "truenas/username": "admin",
  "k8s/ip": "192.0.2.10",
}
const configurationApi = {
  get: async (name: string) => {
    if (!(name in items)) throw new Error(`no ${name}`)
    return items[name]
  },
} as unknown as Parameters<typeof run>[0]

// Intent: the captain's deploy step starts with a check that changes nothing.
describe("license-backup script", () => {
  it.each([
    [undefined, false],
    [{}, false],
    [{ mode: "check" }, false],
    [{ mode: "apply" }, true],
  ])(
    "lets the playbook write only when applying: %j",
    async (options, apply) => {
      jest.mocked(runPlaybook).mockClear()

      await run(configurationApi, undefined, options)

      expect(jest.mocked(runPlaybook).mock.calls).toEqual([
        [
          expect.stringMatching(/src\/deploy\/license-backup\.yml$/),
          [
            {
              machine: "truenas",
              address: "192.0.2.5",
              hostKey: standInHostKey("truenas"),
            },
          ],
          {
            ansible_user: "admin",
            observability_host: "192.0.2.10",
            truenas_license_backup_apply: apply,
          },
        ],
      ])
    },
  )

  it("refuses a mistyped mode before it runs the playbook", async () => {
    jest.mocked(runPlaybook).mockClear()

    await expect(
      run(configurationApi, undefined, { mode: "aply" }),
    ).rejects.toThrow('Unknown mode "aply"; use "check" or "apply".')

    expect(runPlaybook).not.toHaveBeenCalled()
  })
})
