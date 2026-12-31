import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import {
  checkHostKeys,
  requestSigning,
  saveRebuiltHostKey,
} from "@ha/ssh-public-keys"
import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"
import * as terraform from "@ha/terraform"
import path from "path"
import provision from "../provision"

// What the check and the saving do on real machines is tested in @ha/ssh-public-keys and scripts/tests.
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  checkHostKeys: jest.fn(),
  requestSigning: jest.fn(),
  saveRebuiltHostKey: jest.fn(),
}))
jest.mock("@ha/terraform", () => ({ apply: jest.fn() }))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// A disposable key made with ssh-keygen; the private half was discarded.
const PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMivw5ECHV4P1/8tysEjB1NJjVfPVXejSH9opyckEplJ proxmox"
const values: Record<string, string> = {
  "tailscale/ip": "192.0.2.17",
  "tailscale/ssh-host-key": standInHostKey("tailscale"),
  "tailscale/auth-key": "tskey-auth-kTestNotReal-abcdef",
  "tailscale/subnet-routes": "192.0.2.0/24",
  "pihole/ip": "192.0.2.3",
  "pihole2/ip": "192.0.2.4",
  "unifi/ip": "192.0.2.1",
  "pve-next/host": "192.0.2.5",
  "pve-next/ssh-host-key": standInHostKey("pve-next"),
  "pve-next/password": "root-api-password",
  "proxmox-ssh-key/public": PUBLIC_KEY,
  "proxmox/ssh-key/public": PUBLIC_KEY,
  "dev/ssh-key/public": PUBLIC_KEY,
}
const configurationApi = {
  get: async (name: string) => {
    if (!(name in values)) {
      throw new Error(`unexpected read of ${name}`)
    }
    return values[name]
  },
} as unknown as ConfigurationApi<Configuration>

let steps: string[]

beforeEach(() => {
  jest.clearAllMocks()
  steps = []
  jest.mocked(checkHostKeys).mockImplementation(async (hosts) => {
    steps.push(`check ${hosts.map(({ machine }) => machine).join(" ")}`)
  })
  jest.mocked(requestSigning).mockImplementation(async (destination) => {
    steps.push(`ask to sign for ${destination}`)
  })
  jest.mocked(terraform.apply).mockImplementation(async () => {
    steps.push("terraform")
  })
  jest.mocked(runPlaybook).mockImplementation(async (playbook) => {
    steps.push(path.basename(path.dirname(playbook)))
  })
  jest
    .mocked(saveRebuiltHostKey)
    .mockImplementation(async (machine, holder) => {
      steps.push(`save ${machine} through ${holder.machine}`)
    })
})

test("signs in to pve-next as root@pam and changes the container there", async () => {
  await provision(configurationApi)

  expect(jest.mocked(terraform.apply).mock.calls[0]![0]).toMatchObject({
    pmApiUrl: "https://192.0.2.5:8006/api2/json",
    pmUsername: "root@pam",
    pmPassword: "root-api-password",
  })
  expect(jest.mocked(runPlaybook).mock.calls[0]![1]).toMatchObject([
    { machine: "pve-next", address: "192.0.2.5" },
  ])
  expect(requestSigning).toHaveBeenCalledWith("root@192.0.2.5", PUBLIC_KEY)
})

test("makes no container when nobody approves the sign-in", async () => {
  jest.mocked(requestSigning).mockRejectedValue(new Error("not approved"))

  await expect(provision(configurationApi)).rejects.toThrow("not approved")
  expect(steps).toEqual(["check pve-next"])
})

// HOO-1363: "The rebuild saves it, and the next deploy goes on".
test("saves the new container's key, read on the host it was made on, before the deploy signs in to it", async () => {
  await provision(configurationApi)

  expect(steps).toEqual([
    "check pve-next",
    "ask to sign for root@192.0.2.5",
    "terraform",
    "provision",
    "save tailscale through pve-next",
    "deployment",
    "observability",
  ])
})

test("makes no container when the Proxmox host is refused", async () => {
  jest
    .mocked(checkHostKeys)
    .mockRejectedValue(new Error("ssh refused a host key"))

  await expect(provision(configurationApi)).rejects.toThrow("refused")
  expect(steps).toEqual([])
})
