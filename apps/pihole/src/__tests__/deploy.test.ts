const runPlaybook = jest.fn()
const deployObservability = jest.fn()

jest.mock("@ha/ansible", () => ({
  runPlaybook: (...a: unknown[]) => runPlaybook(...a),
}))
jest.mock("../../scripts/deploy-observability", () => ({
  __esModule: true,
  default: (...a: unknown[]) => deployObservability(...a),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import deploy from "../../scripts/deploy"

const values: Record<string, string> = {
  "pihole/ip": "10.2.0.130",
  "pihole2/ip": "10.2.0.131",
  "pihole/password": "secret",
  "unifi/ip": "10.2.0.1",
  "tailscale/subnet-routes": "10.0.0.0/8",
}

describe("deploy", () => {
  beforeEach(() => jest.clearAllMocks())

  it("deploys both Pi-holes, allows the Debian 13 install and never a reinstall", async () => {
    const get = jest.fn(async (key: string) => values[key])

    await deploy({ get } as any)

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars] = runPlaybook.mock.calls[0]
    expect(playbook).toMatch(/deployment\/index\.yml$/)
    expect(hosts).toEqual(["10.2.0.130", "10.2.0.131"])
    expect(vars.pihole_skip_os_check).toBe(true)
    expect(vars).not.toHaveProperty("pihole_reinstall")
    expect(deployObservability).toHaveBeenCalledTimes(1)
  })
})
