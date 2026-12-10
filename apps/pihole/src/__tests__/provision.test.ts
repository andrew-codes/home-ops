const runPlaybook = jest.fn()
const terraformApply = jest.fn()
const deploy = jest.fn()

jest.mock("@ha/ansible", () => ({
  runPlaybook: (...a: unknown[]) => runPlaybook(...a),
}))
jest.mock("@ha/terraform", () => ({
  apply: (...a: unknown[]) => terraformApply(...a),
}))
jest.mock("../../scripts/deploy", () => ({
  __esModule: true,
  default: (...a: unknown[]) => deploy(...a),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import provision from "../../scripts/provision"
import provisionPihole2 from "../../scripts/provision-pihole2"

const values: Record<string, string> = {
  "pihole/ip": "10.2.0.3",
  "pihole2/ip": "10.2.0.4",
  "pihole2/nic": "br0",
  "unifi/ip": "10.0.0.1",
  "truenas/ip": "10.0.0.50",
  "truenas/username": "admin",
  "proxmox/host/pve": "10.0.0.10",
  "proxmox/ip": "10.0.0.10",
  "proxmox/username": "root@pam",
  "proxmox/password": "old-secret",
  "pve-next/host": "10.0.0.11",
  "proxmox/ssh-key/public": "ssh-ed25519 AAA proxmox\n",
  "dev/ssh-key/public": "ssh-ed25519 BBB dev\n",
  "home-assistant/ssh-key-public": "ssh-ed25519 CCC ha\n",
}

// Like the real api, every value is a string; a key it does not have throws.
const makeApi = (overrides: Record<string, string> = {}, only?: string[]) => {
  const all = { ...values, ...overrides }
  const get = jest.fn(async (key: string) => {
    if (only && !only.includes(key)) {
      throw new Error(`unexpected read of ${key}`)
    }
    if (!(key in all)) throw new Error(`missing ${key}`)
    return all[key]
  })
  return { get, api: { get } as any }
}

beforeEach(() => jest.clearAllMocks())

describe("pihole:provision-pihole2", () => {
  test("Runs only the TrueNAS container play, then deploys, without Terraform or Proxmox settings.", async () => {
    const allowed = [
      "pihole2/ip",
      "pihole2/nic",
      "unifi/ip",
      "truenas/ip",
      "truenas/username",
      "proxmox/ssh-key/public",
      "dev/ssh-key/public",
      "home-assistant/ssh-key-public",
    ]
    const { get, api } = makeApi({}, allowed)

    await provisionPihole2(api)

    expect(terraformApply).not.toHaveBeenCalled()
    expect(runPlaybook).toHaveBeenCalledTimes(1)
    const [playbook, hosts, vars] = runPlaybook.mock.calls[0]
    expect(playbook).toMatch(/apps\/truenas\/src\/containers\/index\.yml$/)
    expect(hosts).toEqual(["10.0.0.50"])
    expect(vars).toMatchObject({
      ansible_user: "admin",
      container_name: "pihole2",
      container_ip: "10.2.0.4",
      container_gateway: "10.0.0.1",
      container_nic_attach: "br0",
      container_ssh_keys: [
        "ssh-ed25519 AAA proxmox",
        "ssh-ed25519 BBB dev",
        "ssh-ed25519 CCC ha",
      ],
    })
    expect(deploy).toHaveBeenCalledWith(api)
    const keys = get.mock.calls.map(([k]) => k)
    expect(
      keys.some(
        (k) => k.startsWith("proxmox/") && !k.endsWith("ssh-key/public"),
      ),
    ).toBe(false)
  })
})

describe("pihole:provision", () => {
  test("Refuses to run while the Proxmox settings point at the old host.", async () => {
    const { api } = makeApi()

    await expect(provision(api)).rejects.toThrow(
      /proxmox\/host\/pve \(10\.0\.0\.10\) is not pve-next\/host \(10\.0\.0\.11\).*provision-pihole2/s,
    )
    expect(terraformApply).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  test("Runs the Pi-hole 1 Terraform, then Pi-hole 2, when the settings point at pve-next.", async () => {
    const { api } = makeApi({ "proxmox/host/pve": "10.0.0.11" })

    await provision(api)

    expect(terraformApply).toHaveBeenCalledTimes(1)
    expect(terraformApply.mock.calls[0][0]).toMatchObject({
      pmApiUrl: "https://10.0.0.11/api2/json",
    })
    expect(runPlaybook).toHaveBeenCalledTimes(2)
    expect(deploy).toHaveBeenCalledWith(api)
  })
})
