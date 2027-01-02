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

import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import deploy from "../../scripts/deploy"

const values: Record<string, string> = {
  "pihole/ip": "10.2.0.130",
  "pihole2/ip": "10.2.0.131",
  "pihole/ssh-host-key": standInHostKey("pihole"),
  "pihole2/ssh-host-key": standInHostKey("pihole2"),
  "pihole/password": "secret",
  "unifi/ip": "10.2.0.1",
  "tailscale/subnet-routes": "10.0.0.0/8",
  "home-gateway/ip": "100.64.0.10",
}

// A configuration that lacks a key, or fails to read it, throws what `op read` says.
const configurationWith = (gateway: string | Error) =>
  ({
    get: async (key: string) => {
      const value = key === "home-gateway/ip" ? gateway : values[key]
      if (value instanceof Error) throw value
      return value
    },
  }) as any

describe("deploy", () => {
  beforeEach(() => jest.clearAllMocks())

  it("deploys both Pi-holes, allows the Debian 13 install and never a reinstall", async () => {
    await deploy(configurationWith(values["home-gateway/ip"]))

    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars] = runPlaybook.mock.calls[0]
    expect(playbook).toMatch(/deployment\/index\.yml$/)
    expect(hosts).toEqual([
      {
        machine: "pihole",
        address: "10.2.0.130",
        hostKey: standInHostKey("pihole"),
      },
      {
        machine: "pihole2",
        address: "10.2.0.131",
        hostKey: standInHostKey("pihole2"),
      },
    ])
    expect(vars.pihole_skip_os_check).toBe(true)
    expect(vars).not.toHaveProperty("pihole_reinstall")
    expect(deployObservability).toHaveBeenCalledTimes(1)
  })

  // The ask: one deploy also brings back the home names. The addresses are Tailscale's.
  it("passes every home name to the play", async () => {
    await deploy(configurationWith("100.64.0.10\n"))

    expect(runPlaybook.mock.calls[0][2].pihole_dns_hosts).toEqual([
      "100.64.0.10 ha.smith-simms.family",
      "100.64.0.10 grafana.smith-simms.family",
      "100.64.0.10 zwave.smith-simms.family",
      "100.64.0.10 ps.smith-simms.family",
      "100.64.0.10 nas.smith-simms.family",
      "100.64.0.10 synology.smith-simms.family",
      "100.64.0.10 homebox.smith-simms.family",
      "100.64.0.10 c4.smith-simms.family",
    ])
  })

  it.each([
    [
      "missing",
      new Error(`[ERROR] "home-gateway" isn't an item in the "agents" vault.`),
    ],
    ["empty", " \n"],
  ])(
    "deploys and leaves the home names alone when the gateway address is %s",
    async (_what, gateway) => {
      await deploy(configurationWith(gateway))

      expect(runPlaybook).toHaveBeenCalledTimes(1)
      expect(runPlaybook.mock.calls[0][2]).not.toHaveProperty(
        "pihole_dns_hosts",
      )
    },
  )

  it.each([
    ["is not a Tailscale one", "192.168.1.5", /Tailscale IPv4/],
    [
      "cannot be read",
      new Error("You are not signed in to 1Password"),
      /not signed in/,
    ],
  ])(
    "touches no Pi-hole when the gateway address %s",
    async (_what, gateway, message) => {
      await expect(deploy(configurationWith(gateway))).rejects.toThrow(message)

      expect(runPlaybook).not.toHaveBeenCalled()
      expect(deployObservability).not.toHaveBeenCalled()
    },
  )
})
