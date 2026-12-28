import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import * as terraform from "@ha/terraform"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import provision from "../provision"
import resizeDisk from "../resize-disk"

jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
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
  ;(terraform.plan as jest.Mock)
    .mockReset()
    .mockResolvedValue({ resource_changes: [] })
  ;(terraform.applyPlan as jest.Mock).mockReset().mockResolvedValue(undefined)
  ;(runPlaybook as jest.Mock).mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  process.env = { ...before }
  fs.rmSync(root, { recursive: true, force: true })
})

/** Has every step of a provision run call `at` with its name before it ends. */
const duringProvision = (at: (step: string) => unknown) => {
  ;(terraform.plan as jest.Mock).mockImplementation(async () => {
    await at("plan")
    return { resource_changes: [] }
  })
  ;(runPlaybook as jest.Mock).mockImplementation(async (playbook) => {
    await at(path.basename(playbook))
  })
  ;(terraform.applyPlan as jest.Mock).mockImplementation(async () => {
    await at("apply")
  })
}

const hasFlock = spawnSync("flock", ["--version"]).status === 0

// Intent, from the review of the 1 TiB disk: the provider replaces a disk that grew after the plan
// with an empty one, so nothing may grow it between the plan and the end of the apply.
;(hasFlock ? describe : describe.skip)("the lock on the disk's size", () => {
  /** The disk_lock_file resize-disk.yml gets, under the stand-in's root. */
  const lockFile = async () => {
    await resizeDisk(configurationApi())
    const [[, , vars]] = (runPlaybook as jest.Mock).mock.calls
    ;(runPlaybook as jest.Mock).mockClear()
    return String(vars.disk_lock_file).replace(/^\/run\//, `${root}/`)
  }
  /** Whether resize-disk.yml could grow the disk now: it takes the lock with these words. */
  const canGrow = (file: string) =>
    spawnSync("flock", [
      ...["--nonblock", "--conflict-exit-code", "75", file, "true"],
    ]).status === 0

  const steps = ["plan", "pve-prepare.yml", "apply", "provision.yml"]

  it.each([["nowhere"], ...steps.map((step) => [step])])(
    "keeps the disk from growing from the plan to the end of the apply, in a run that fails at: %s",
    async (failing) => {
      const file = await lockFile()
      const growable: Record<string, boolean> = {}
      duringProvision((step) => {
        growable[step] = canGrow(file)
        if (step === failing) throw new Error(`${step} failed`)
      })

      const run = provision(configurationApi())
      if (failing === "nowhere") await run
      else await expect(run).rejects.toThrow(`${failing} failed`)

      const reached =
        failing === "nowhere"
          ? steps
          : steps.slice(0, steps.indexOf(failing) + 1)
      expect(growable).toEqual(
        Object.fromEntries(
          reached.map((step) => [step, step === "provision.yml"]),
        ),
      )
      expect(canGrow(file)).toBe(true)
    },
  )

  it("refuses a second provision before it plans", async () => {
    duringProvision(async (step) => {
      if (step !== "apply") return
      await expect(provision(configurationApi())).rejects.toThrow(
        /Another run is changing the firstmate VM.*Nothing was changed/,
      )
    })

    await provision(configurationApi())

    expect(terraform.plan).toHaveBeenCalledTimes(1)
  })

  it("does not apply once the connection that held the lock is gone", async () => {
    const file = await lockFile()
    duringProvision((step) => {
      if (step === "pve-prepare.yml") spawnSync("fuser", ["--kill", file])
    })

    await expect(provision(configurationApi())).rejects.toThrow(
      /kept the disk of the firstmate VM locked is gone/,
    )

    expect(terraform.applyPlan).not.toHaveBeenCalled()
  })
})

// Intent, from the review: the plays that run on the host as root reach only the host whose key was
// saved, and the person who runs them sees the key's approval prompt before ssh waits for it.
describe("the login to the Proxmox host", () => {
  const targets: Array<[string, typeof provision]> = [
    ["resize-disk", resizeDisk],
    ...(hasFlock
      ? ([["provision", provision]] as Array<[string, typeof provision]>)
      : []),
  ]

  it.each(targets)(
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
          expect(hosts).toEqual(["pve-host.invalid"])
          pins.push(fs.readFileSync(knownHosts, "utf8"))
        },
      )

      await run(configurationApi())

      expect(pins.length).toBeGreaterThan(0)
      expect(new Set(pins)).toEqual(new Set([`pve-host.invalid ${HOST_KEY}\n`]))
    },
  )

  it("stops before it reaches the host when no host key is saved", async () => {
    await expect(
      resizeDisk(configurationApi({ "pve-next/ssh-host-key": "" })),
    ).rejects.toThrow(/pve-next\/ssh-host-key/)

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
    expect(log.slice(0, 2)).toEqual(["signature", "login"])
  })
})
