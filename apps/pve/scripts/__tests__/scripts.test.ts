import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"

import deploy from "../deploy"
import deployMetrics from "../deploy-metrics"
import deployObservability from "../deploy-observability"
import { withOperatorIdentity } from "../operator-identity"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock("../operator-identity", () => ({ withOperatorIdentity: jest.fn() }))

// Intent: HOO-529 part multi-node-deploy. PVE_NODE=pve-node-2 deploys the node of the
// 1Password item pve-node-2 (fields hostname, host, password); without PVE_NODE every target
// behaves as it did for pve-next. The values are made up: the real ones never enter the repository.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto laptop"

const values: Record<string, string> = {
  "pve-next/host": "192.0.2.5",
  "pve-next/password": "next-root-password",
  "pve-node-2/hostname": "node-b\n",
  "pve-node-2/host": "192.0.2.6",
  "pve-node-2/password": "node-two-root-password",
  "pve-node-2/address": "192.0.2.6/24",
  "pve-node-2/gateway": "192.0.2.1",
  "proxmox-ssh-key/public": `${KEY}\n`,
  "truenas/ip": "192.0.2.20",
  "pve-next-iso/share": "isos",
  "pve-next-iso/username": "iso-user",
  "pve-next-iso/password": "iso-password",
  "pbs/ip": "192.0.2.21",
  "pbs/backup-username": "backup",
  "pbs/backup-password": "backup-password",
  "pbs/fingerprint": "AA:BB",
  "nut/monitor-username": "monitor",
  "nut/monitor-password": "monitor-password",
  "k8s/ip": "192.0.2.30",
}

const configuration = (
  overrides: Record<string, string> = {},
): ConfigurationApi<Configuration> => {
  const all = { ...values, ...overrides }
  return {
    get: jest.fn(async (name: string) => {
      if (!(name in all)) throw new Error(`no value for ${name}`)
      return all[name]
    }),
    getNames: () => [...Object.keys(all), "pve-node-2/hostname"],
    set: jest.fn(),
  } as unknown as ConfigurationApi<Configuration>
}

const run = jest.mocked(runPlaybook)
const identity = jest.mocked(withOperatorIdentity)
const originalEnv = process.env

beforeEach(() => {
  jest.clearAllMocks()
  // The shared jest config resets mock implementations between tests, so it is set here.
  identity.mockImplementation(async (_keys, _host, _password, use) =>
    use({ vars: {}, secretVars: {} }, [KEY]),
  )
  process.env = { ...originalEnv }
  delete process.env.PVE_NODE
  delete process.env.PVE_NODE_ADDRESSING
})
afterAll(() => {
  process.env = originalEnv
})

describe.each([
  ["deploy", deploy],
  ["deploy-metrics", deployMetrics],
  ["deploy-observability", deployObservability],
])("%s without PVE_NODE", (_name, target) => {
  it("configures pve-next at its own address with no node variables", async () => {
    await target(configuration())
    const [, hosts, vars] = run.mock.calls[0]
    expect(hosts).toEqual(["192.0.2.5"])
    expect(vars).not.toHaveProperty("pve_node_name")
    expect(vars).not.toHaveProperty("pve_node_profile")
    expect(vars).not.toHaveProperty("pve_network_mode")
  })
})

describe.each([
  ["deploy", deploy],
  ["deploy-metrics", deployMetrics],
  ["deploy-observability", deployObservability],
])("%s with PVE_NODE=pve-node-2", (_name, target) => {
  it("configures the node at the address of its item", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await target(configuration())
    expect(run.mock.calls[0][1]).toEqual(["192.0.2.6"])
  })
})

describe("deploy", () => {
  it("logs in to pve-next with the pve-next root password", async () => {
    await deploy(configuration())
    expect(identity.mock.calls[0].slice(1, 3)).toEqual([
      "192.0.2.5",
      "next-root-password",
    ])
  })

  it("logs in to the node with the root password of its own item and tells the play its name", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await deploy(configuration())
    expect(identity.mock.calls[0].slice(1, 3)).toEqual([
      "192.0.2.6",
      "node-two-root-password",
    ])
    const [, hosts, vars, , secretVars] = run.mock.calls[0]
    expect(hosts).toEqual(["192.0.2.6"])
    expect(vars).toMatchObject({
      pve_node_profile: "member",
      pve_node_name: "node-b",
    })
    expect(vars).not.toHaveProperty("pve_network_mode")
    expect(JSON.stringify(vars)).not.toContain("node-two-root-password")
    expect(JSON.stringify(secretVars)).not.toContain("node-two-root-password")
  })

  it("keeps DHCP for a node unless static addressing is asked for", async () => {
    process.env.PVE_NODE = "pve-node-2"
    const api = configuration()
    await deploy(api)
    expect(api.get).not.toHaveBeenCalledWith("pve-node-2/address")
  })

  it("pins the address and gateway of the item with PVE_NODE_ADDRESSING=static", async () => {
    process.env.PVE_NODE = "pve-node-2"
    process.env.PVE_NODE_ADDRESSING = "static"
    await deploy(configuration())
    expect(run.mock.calls[0][2]).toMatchObject({
      pve_network_mode: "static",
      pve_static_address: "192.0.2.6/24",
      pve_static_gateway: "192.0.2.1",
    })
  })

  it.each([
    ["an address with no prefix length", { "pve-node-2/address": "192.0.2.6" }],
    ["an address that is not the host", { "pve-node-2/address": "192.0.2.7/24" }],
    ["a gateway that is not an address", { "pve-node-2/gateway": "gateway" }],
  ])("refuses static addressing with %s", async (_why, overrides) => {
    process.env.PVE_NODE = "pve-node-2"
    process.env.PVE_NODE_ADDRESSING = "static"
    await expect(deploy(configuration(overrides))).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })

  it("refuses static addressing for pve-next, whose address stays with DHCP", async () => {
    process.env.PVE_NODE_ADDRESSING = "static"
    await expect(deploy(configuration())).rejects.toThrow(/needs PVE_NODE/)
  })

  it("refuses a node it reads no item for, rather than deploying to pve-next", async () => {
    process.env.PVE_NODE = "pve-node-3"
    await expect(deploy(configuration())).rejects.toThrow(/not a node/)
    expect(run).not.toHaveBeenCalled()
  })

  it("refuses a host name that is not one", async () => {
    process.env.PVE_NODE = "pve-node-2"
    await expect(
      deploy(configuration({ "pve-node-2/hostname": "node b; reboot" })),
    ).rejects.toThrow(/not a host name/)
  })
})
