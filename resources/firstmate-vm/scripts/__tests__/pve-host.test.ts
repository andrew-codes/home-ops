import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import provision from "../provision"
import resizeDisk from "../resize-disk"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
// It reads the new guest's key over the login that is tested here, in a program of its own.
jest.mock("@ha/ssh-public-keys", () => ({
  ...jest.requireActual("@ha/ssh-public-keys"),
  saveRebuiltHostKey: jest.fn(),
}))
jest.mock("@ha/terraform", () => ({
  plan: jest.fn(),
  applyPlan: jest.fn(),
  statePull: jest.fn(),
}))
jest.mock("@ha/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

// Disposable keys made with ssh-keygen; the private halves were discarded.
const KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGMMsM+WlZcz8sWFxxyioi0EhuFQUwUPHTC6y3qPyJto operator"
const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOeV31jB7LaKEQLOUK25oAzoFy6aOpsX9R+W+1UQrE6D"

// A name that never resolves, so a test that missed the stand-in ssh would reach no host.
const values: Record<string, string> = {
  "pve-next/host": "pve-host.invalid",
  "pve-next/password": "root-api-password",
  "pve-next/ssh-host-key": `${HOST_KEY} root@pve-next\n`,
  "proxmox-ssh-key/public": `${KEY}\n`,
  "firstmate-vm/ip": "10.2.0.182",
  "firstmate-vm/username": "dev",
  "firstmate-vm/public": `${KEY}\n`,
  "firstmate-vm/keyring-password": "keyring password",
  "unifi/ip": "10.0.0.1",
  "proxmox/nameserver": "10.2.0.130",
  "proxmox/vm-template-id": "9000",
}

const configurationApi = (overrides: Record<string, string> = {}) =>
  ({
    get: async (name: string) => ({ ...values, ...overrides })[name],
  }) as unknown as ConfigurationApi<Configuration>

const before = { ...process.env }
let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pve-host-"))
  process.env.STAND_IN_ROOT = root
  process.env.PATH = `${path.join(__dirname, "fixtures", "bin")}:${before.PATH}`
  delete process.env.SSH_AUTH_SOCK
  ;(terraform.statePull as jest.Mock).mockReset().mockResolvedValue(
    // What `terraform state pull` printed for a key with no state, on Terraform 1.15.3.
    JSON.stringify({ version: 4, serial: 0, lineage: "", resources: [] }),
  )
  ;(terraform.plan as jest.Mock).mockReset().mockResolvedValue({
    resource_changes: [{ address: "vm", change: { actions: ["create"] } }],
  })
  ;(terraform.applyPlan as jest.Mock).mockReset().mockResolvedValue(undefined)
  ;(runPlaybook as jest.Mock).mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  process.env = { ...before }
  fs.rmSync(root, { recursive: true, force: true })
})

// Intent, from the review: the plays that run on the host as root reach only the host whose key was
// saved, and the person who runs them sees the key's approval prompt before ssh waits for it.
describe("the login to the Proxmox host", () => {
  it.each([
    ["resize-disk", resizeDisk],
    ["provision", provision],
  ])(
    "%s runs its plays on the host with the saved key only",
    async (_, run) => {
      const pins: string[] = []
      ;(runPlaybook as jest.Mock).mockImplementation(
        async (_playbook, hosts, vars) => {
          const options = String(vars.ansible_ssh_common_args)
          const [, knownHosts] =
            /-o StrictHostKeyChecking=yes -o UserKnownHostsFile=(\S+) -o GlobalKnownHostsFile=\/dev\/null/.exec(
              options,
            ) ?? []
          expect(vars.ansible_host_key_checking).toBe("true")
          expect(hosts).toEqual([
            {
              machine: "pve-next",
              address: "pve-host.invalid",
              hostKey: HOST_KEY,
            },
          ])
          pins.push(fs.readFileSync(knownHosts, "utf8"))
        },
      )

      await run(configurationApi())

      expect(pins.length).toBeGreaterThan(0)
      expect(new Set(pins)).toEqual(
        new Set([`pve-host.invalid,[pve-host.invalid]:* ${HOST_KEY}\n`]),
      )
    },
  )

  it("stops before it reaches the host when no host key is saved", async () => {
    await expect(
      resizeDisk(
        configurationApi({
          "pve-next/ssh-host-key": "",
          "proxmox-firstmate-ssh/host-key-pve-next": "",
        }),
      ),
    ).rejects.toThrow("scripts/bin/save-host-key pve-next")

    expect(fs.existsSync(path.join(root, "log"))).toBe(false)
    expect(runPlaybook).not.toHaveBeenCalled()
  })

  it("asks the agent for a signature with the key before ssh uses it", async () => {
    const blob = Buffer.from(KEY.split(" ")[1], "base64")
    const field = (data: Buffer) => {
      const length = Buffer.alloc(4)
      length.writeUInt32BE(data.length)
      return Buffer.concat([length, data])
    }
    // An agent that holds the key: request 11 lists its keys, 13 asks for a signature, which it refuses.
    const agent = net.createServer((connection) => {
      connection.on("data", (request) => {
        if (request[4] === 13) fs.appendFileSync(`${root}/log`, "signature\n")
        connection.write(
          field(
            request[4] === 11
              ? Buffer.concat([
                  Buffer.from([12, 0, 0, 0, 1]),
                  field(blob),
                  field(Buffer.from("operator")),
                ])
              : Buffer.from([5]),
          ),
        )
      })
    })
    process.env.SSH_AUTH_SOCK = path.join(root, "agent")
    await new Promise<void>((done) =>
      agent.listen(process.env.SSH_AUTH_SOCK, done),
    )
    try {
      await resizeDisk(configurationApi())
    } finally {
      agent.close()
    }

    const log = fs.readFileSync(path.join(root, "log"), "utf8").split("\n")
    expect(log.slice(0, 3)).toEqual(["question", "signature", "login"])
  })
})
