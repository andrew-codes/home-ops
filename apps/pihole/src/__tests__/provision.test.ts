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

// Disposable keys made with ssh-keygen; the private halves were discarded.
const PROXMOX_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox"
const DEV_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKNAMgbIuirqAb8/ldNSgYYDdzpQeKD4BKX4oFuVucXP dev"
const DEV_KEY_2 =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto Andrew's laptop: second"
const HA_KEY =
  "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBOPcCi7TXorFYSCuKiM/NcqDNNszgMqc2Thy4E0vkdYNsW0U5WTpBRWQsm0+o56+0hPS/LJbbQeGvEMRCZEnxh4= ha"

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
  "proxmox/ssh-key/public": `${PROXMOX_KEY}\n`,
  // Two keys on separate lines, one with a quote and a colon-space in its comment.
  "dev/ssh-key/public": `${DEV_KEY}\r\n${DEV_KEY_2}\n`,
  "home-assistant/ssh-key-public": `${HA_KEY}\n${PROXMOX_KEY}\n`,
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
    const [playbook, hosts, vars, , secretVars] = runPlaybook.mock.calls[0]
    expect(playbook).toMatch(/apps\/truenas\/src\/containers\/index\.yml$/)
    expect(hosts).toEqual(["10.0.0.50"])
    expect(vars).toMatchObject({
      ansible_user: "admin",
      container_name: "pihole2",
      container_ip: "10.2.0.4",
      container_gateway: "10.0.0.1",
      container_nic_attach: "br0",
    })
    // The keys travel in the private vars file as literal text, never on the command
    // line. The home-assistant field repeats the proxmox key: kept once, first comment.
    expect(vars).not.toHaveProperty("container_ssh_keys")
    expect(secretVars).toEqual({
      container_ssh_keys: [PROXMOX_KEY, DEV_KEY, DEV_KEY_2, HA_KEY].map(
        (key) => ({ __ansible_unsafe: key }),
      ),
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
  test("Runs the Pi-hole 1 Terraform, then Pi-hole 2.", async () => {
    const { api } = makeApi()

    await provision(api)

    expect(terraformApply).toHaveBeenCalledTimes(1)
    expect(terraformApply.mock.calls[0][0]).toMatchObject({
      pmApiUrl: "https://10.0.0.10/api2/json",
      // One key per line, in field order, the repeat dropped.
      sshKey: [PROXMOX_KEY, DEV_KEY, DEV_KEY_2, HA_KEY].join("\n"),
    })
    expect(runPlaybook).toHaveBeenCalledTimes(2)
    expect(deploy).toHaveBeenCalledWith(api)
  })
})
