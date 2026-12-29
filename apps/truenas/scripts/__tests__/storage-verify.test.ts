import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import path from "path"

const runPlaybook = jest.fn().mockResolvedValue(undefined)

jest.mock("@ha/ansible", () => ({ runPlaybook }))
jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))

import run from "../storage-verify"

const config = (values: Record<string, string>) =>
  ({ get: async (name: string) => values[name] }) as never

describe("storage-verify", () => {
  const env = process.env
  beforeEach(() => {
    runPlaybook.mockClear()
    process.env = { ...env }
  })
  afterAll(() => {
    process.env = env
  })

  test("runs the verify playbook against the NAS with its configuration", async () => {
    process.env.TRUENAS_ISCSI_PATH = "both"
    await run(
      config({
        "truenas/ip": "10.0.0.5",
        "truenas/ssh-host-key": standInHostKey("truenas"),
        "truenas/username": "admin",
        "k8s/ip": "10.0.0.9",
        "truenas/health-dir": "/mnt/tank/health",
      }),
    )

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars] = runPlaybook.mock.calls[0]
    expect(path.basename(playbook)).toBe("storage-verify.yml")
    expect(hosts).toEqual([
      {
        machine: "truenas",
        address: "10.0.0.5",
        hostKey: standInHostKey("truenas"),
      },
    ])
    expect(vars).toMatchObject({
      ansible_user: "admin",
      observability_host: "10.0.0.9",
      truenas_iscsi_portal_ip: "10.0.0.5",
      truenas_iscsi_path: "both",
      health_dir: "/mnt/tank/health",
    })
  })

  test("still verifies the NAS when truenas/health-dir cannot be read", async () => {
    const values: Record<string, string> = {
      "truenas/ip": "10.0.0.5",
      "truenas/ssh-host-key": standInHostKey("truenas"),
      "truenas/username": "admin",
      "k8s/ip": "10.0.0.9",
    }

    await run({
      get: async (name: string) => {
        if (!(name in values)) throw new Error(`no ${name}`)
        return values[name]
      },
    } as never)

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    expect(runPlaybook.mock.calls[0][2]).toMatchObject({ health_dir: "" })
  })
})
