const runPlaybook = jest.fn()
const terraformPlan = jest.fn()
const terraformApplyPlan = jest.fn()
const deploy = jest.fn()
const requestSigning = jest.fn()

jest.mock("@ha/ansible", () => ({
  ...jest.requireActual("@ha/ansible"),
  runPlaybook: (...a: unknown[]) => runPlaybook(...a),
}))
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  requestSigning: (...a: unknown[]) => requestSigning(...a),
}))
jest.mock("@ha/terraform", () => ({
  plan: (...a: unknown[]) => terraformPlan(...a),
  applyPlan: (...a: unknown[]) => terraformApplyPlan(...a),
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
  "pve-next/host": "192.0.2.5",
  "pve-next/password": "root-api-password",
  "proxmox-ssh-key/public": `${DEV_KEY}\n`,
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

// Terraform 1.15.3's `show -json` for provision.tf, with the old Pi-hole 2 still in the state.
const planned = (...actions: string[]) => ({
  file: "/tmp/plan",
  resource_changes: [
    { address: "proxmox_lxc.pihole1[0]", change: { actions } },
    { address: "proxmox_lxc.pihole2[0]", change: { actions: ["forget"] } },
  ],
})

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

    expect(terraformPlan).not.toHaveBeenCalled()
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
    // The keys travel as secret variables, as literal text, never on the command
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

// Intent (the task's goal): pihole:provision signs in to pve-next, and makes Pi-hole 1 only when
// asked (README.md, "Pi-hole 1 Terraform").
describe("pihole:provision", () => {
  test("Asked for Pi-hole 1, it signs in to pve-next and starts the container there, then does Pi-hole 2.", async () => {
    const { get, api } = makeApi()
    terraformPlan.mockResolvedValue(planned("create"))

    await provision(api, undefined, { createPihole1: true })

    expect(terraformApplyPlan).toHaveBeenCalledTimes(1)
    expect(terraformApplyPlan.mock.calls[0][0]).toEqual(planned("create"))
    expect(terraformPlan.mock.calls[0][0]).toMatchObject({
      pmApiUrl: "https://192.0.2.5:8006/api2/json",
      pmUsername: "root@pam",
      pmPassword: "root-api-password",
      // One key per line, in field order, the repeat dropped.
      sshKey: [PROXMOX_KEY, DEV_KEY, DEV_KEY_2, HA_KEY].join("\n"),
    })
    expect(runPlaybook).toHaveBeenCalledTimes(2)
    expect(runPlaybook.mock.calls[0][1]).toEqual(["192.0.2.5"])
    // The root login there checks the host key (README.md, "Pi-hole 1 Terraform").
    expect(runPlaybook.mock.calls[0][2]).toMatchObject({
      ansible_host_key_checking: true,
      ansible_ssh_common_args: "-o StrictHostKeyChecking=yes",
      ansible_ssh_args: "-C -o ControlPath=none",
    })
    expect(get.mock.calls.map(([key]) => key)).not.toContain("proxmox/password")
    expect(deploy).toHaveBeenCalledWith(api)
    // The key that logs in as root is approved before anything is planned (d-bazooo).
    expect(requestSigning).toHaveBeenCalledWith("root@192.0.2.5", DEV_KEY)
    expect(requestSigning.mock.invocationCallOrder[0]).toBeLessThan(
      terraformPlan.mock.invocationCallOrder[0]!,
    )
  })

  test("A sign-in nobody approves stops the run before anything is planned.", async () => {
    requestSigning.mockRejectedValueOnce(new Error("not approved"))

    await expect(
      provision(makeApi().api, undefined, { createPihole1: true }),
    ).rejects.toThrow("not approved")

    expect(terraformPlan).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  test("Not asked for Pi-hole 1, it stops before it reads anything and says what to run.", async () => {
    const { get, api } = makeApi()

    await expect(provision(api)).rejects.toThrow(
      /already exists on pve-next.*pihole:provision-pihole2.*--createPihole1=true/,
    )

    expect(get).not.toHaveBeenCalled()
    expect(terraformPlan).not.toHaveBeenCalled()
    expect(runPlaybook).not.toHaveBeenCalled()
    expect(deploy).not.toHaveBeenCalled()
  })

  // Once a recovery has put Pi-hole 1 in the state, a run would change the running container.
  test.each([
    ["change in place", ["update"]],
    ["replacement", ["delete", "create"]],
    ["plan with no change", ["no-op"]],
  ])(
    "Asked for Pi-hole 1, it refuses a %s and applies nothing.",
    async (_, actions) => {
      terraformPlan.mockResolvedValue(planned(...actions))

      await expect(
        provision(makeApi().api, undefined, { createPihole1: true }),
      ).rejects.toThrow(/only creates a lost Pi-hole 1.*nothing was changed/)

      expect(terraformApplyPlan).not.toHaveBeenCalled()
      expect(runPlaybook).not.toHaveBeenCalled()
      expect(deploy).not.toHaveBeenCalled()
    },
  )
})
