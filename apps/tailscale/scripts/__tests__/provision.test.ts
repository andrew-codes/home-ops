// Intent (the task's goal): tailscale:provision signs in to pve-next with pve-next's own entries,
// not the old host's, and reaches the same host for the container's settings.
const runPlaybook = jest.fn()
const terraformApply = jest.fn()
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
  apply: (...a: unknown[]) => terraformApply(...a),
}))
jest.mock("../deploy", () => ({ __esModule: true, default: jest.fn() }))
jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))

import provision from "../provision"

const values: Record<string, string> = {
  "tailscale/ip": "10.2.0.170",
  "unifi/ip": "10.0.0.1",
  "pihole/ip": "10.2.0.3",
  "pihole2/ip": "10.2.0.4",
  "pve-next/host": "192.0.2.5",
  "pve-next/password": "root-api-password",
  "proxmox-ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator",
  "proxmox/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox",
  "dev/ssh-key/public":
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKNAMgbIuirqAb8/ldNSgYYDdzpQeKD4BKX4oFuVucXP dev",
}

test("signs in to pve-next as root@pam and changes the container there", async () => {
  // Like the real api, a key it does not have throws, so an old field fails the run.
  const get = async (key: string) => {
    if (!(key in values)) throw new Error(`unexpected read of ${key}`)
    return values[key]
  }

  await provision({ get } as never)

  expect(terraformApply.mock.calls[0][0]).toMatchObject({
    pmApiUrl: "https://192.0.2.5:8006/api2/json",
    pmUsername: "root@pam",
    pmPassword: "root-api-password",
  })
  expect(runPlaybook.mock.calls[0][1]).toEqual(["192.0.2.5"])
  // The root login there checks the host key (apps/tailscale/README.md).
  expect(runPlaybook.mock.calls[0][2]).toMatchObject({
    ansible_host_key_checking: true,
    ansible_ssh_common_args: "-o StrictHostKeyChecking=yes",
    ansible_ssh_args: "-C -o ControlPath=none",
  })
  // The key that logs in as root is approved before anything is created (d-bazooo).
  expect(requestSigning).toHaveBeenCalledWith(
    "root@192.0.2.5",
    values["proxmox-ssh-key/public"],
  )
  expect(requestSigning.mock.invocationCallOrder[0]).toBeLessThan(
    terraformApply.mock.invocationCallOrder[0]!,
  )
})
