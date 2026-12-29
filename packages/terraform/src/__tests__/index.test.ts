import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import sh from "shelljs"

jest.mock("@ha/logger", () => ({ logger: { info: jest.fn() } }))
jest.mock("@ha/shell-utils", () => ({
  throwIfError: async (child: unknown) => child,
}))
jest.mock("shelljs", () => ({ __esModule: true, default: { exec: jest.fn() } }))

const item: Record<string, string | undefined> = {}
// Not a jest.fn: the project's jest config resets mock implementations before each test.
let reads = 0
const rejects = new Set<string>()
jest.mock("@ha/configuration-1password", () => ({
  onePasswordConfiguration: {
    get: async (name: string) => {
      reads += 1
      if (rejects.has(name)) throw new Error(item[name])
      return item[name]
    },
  },
}))

const exec = sh.exec as unknown as jest.Mock

// Each test needs a fresh module: the four fields are read once per process.
const load = (): typeof import("../index") => {
  let module: typeof import("../index")
  jest.isolateModules(() => {
    module = require("../index")
  })
  return module!
}

// The `terraform-state` item as the captain fills it in (HOO-217): a private bucket of
// its own and an application key limited to it.
const fillItem = () => {
  item["terraform-state/bucket"] = "home-ops-terraform-state"
  item["terraform-state/s3-url"] = "https://s3.us-west-004.backblazeb2.com"
  item["terraform-state/key-id"] = "004abc"
  item["terraform-state/application-key"] = "K004secret"
}

// Jest's `process` never ends, so each test ends it: what a run does then is kept here.
let onExit: Array<() => void> = []

beforeEach(() => {
  onExit = []
  jest.spyOn(process, "once").mockImplementation(((
    event: string,
    handler: () => void,
  ) => {
    if (event === "exit") onExit.push(handler)
    return process
  }) as typeof process.once)
  for (const key of Object.keys(item)) delete item[key]
  fillItem()
  reads = 0
  rejects.clear()
  // The command's stdout, which `throwIfError` is mocked to hand back unchanged.
  exec.mockImplementation(() => "{}")
})

afterEach(() => {
  jest.restoreAllMocks()
  onExit.forEach((handler) => handler())
})

describe("terraform backend", () => {
  it("inits against the bucket without prompting, then plans and applies", async () => {
    await load().apply({ vmId: 1 }, "/work", "/data")

    const [command, options] = exec.mock.calls[0]
    expect(command).toMatch(
      /^terraform init --upgrade && terraform plan --out="(.+)" && terraform apply "\1"$/,
    )
    expect(options.cwd).toBe("/work")
    expect(options.env).toMatchObject({
      // -input=false keeps a leftover local state from being copied over the shared one.
      TF_CLI_ARGS_init:
        "-input=false -backend-config=bucket=home-ops-terraform-state",
      AWS_ACCESS_KEY_ID: "004abc",
      AWS_SECRET_ACCESS_KEY: "K004secret",
      AWS_ENDPOINT_URL_S3: "https://s3.us-west-004.backblazeb2.com",
      AWS_REGION: "us-west-004",
      AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
      TF_VAR_vmId: "1",
    })
  })

  it.each([
    ["plan", (t: ReturnType<typeof load>) => t.plan(undefined, "/w", "/d")],
    [
      "applyPlan",
      (t: ReturnType<typeof load>) =>
        t.applyPlan({ file: "/no-such-folder/plan" }, undefined, "/w", "/d"),
    ],
    ["statePull", (t: ReturnType<typeof load>) => t.statePull("/w", "/d")],
  ])(
    "%s gives every Terraform run the bucket's credentials",
    async (_name, call) => {
      await call(load())

      expect(exec.mock.calls.length).toBeGreaterThan(0)
      for (const [, options] of exec.mock.calls) {
        expect(options.env).toMatchObject({
          AWS_ACCESS_KEY_ID: "004abc",
          AWS_REGION: "us-west-004",
        })
      }
    },
  )

  // resources/k8s-ci checks a destroy plan and applies that same plan.
  it("plans a removal when asked to destroy", async () => {
    await load().plan(undefined, "/w", "/d", { destroy: true })

    expect(exec.mock.calls[0][0]).toMatch(
      /^terraform init --upgrade && terraform plan -destroy --out="/,
    )
  })

  it("reads the state through the backend and keeps init's output out of it", async () => {
    exec.mockImplementation((command: string) =>
      command.startsWith("terraform init")
        ? "Initializing the backend..."
        : '{"resources":[]}',
    )

    await expect(load().statePull("/w", "/d")).resolves.toBe('{"resources":[]}')

    expect(exec.mock.calls.map(([command]) => command)).toEqual([
      "terraform init --upgrade",
      "terraform state pull",
    ])
  })

  it("reads the four fields once for a run of several commands", async () => {
    await load().plan(undefined, "/w", "/d")

    expect(exec).toHaveBeenCalledTimes(2)
    expect(reads).toBe(4)
  })

  it.each([
    "terraform-state/bucket",
    "terraform-state/s3-url",
    "terraform-state/key-id",
    "terraform-state/application-key",
  ])("stops before Terraform runs when %s is missing", async (name) => {
    item[name] = ""

    await expect(load().statePull("/w", "/d")).rejects.toThrow(
      `Configuration value not found, ${name}`,
    )
    expect(exec).not.toHaveBeenCalled()
  })

  // HOO-272: the likeliest setup mistakes get the message written for them.
  it("says what is wrong when the S3 endpoint was saved without https://", async () => {
    item["terraform-state/s3-url"] = "s3.us-west-004.backblazeb2.com"

    await expect(load().statePull("/w", "/d")).rejects.toThrow(
      /s3-url must be the bucket's S3 endpoint with https:\/\/.*"s3\.us-west-004\.backblazeb2\.com"/,
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it("names the field, and keeps op's reason, when 1Password cannot read it", async () => {
    item["terraform-state/key-id"] =
      "boom: item terraform-state isn't in vault home-ops"
    rejects.add("terraform-state/key-id")

    await expect(load().statePull("/w", "/d")).rejects.toThrow(
      /Configuration value not found, terraform-state\/key-id.*isn't in vault home-ops/,
    )
    expect(exec).not.toHaveBeenCalled()
  })

  it("refuses a bucket name that is not a Backblaze bucket name", async () => {
    item["terraform-state/bucket"] = 'x" && rm -rf / #'

    await expect(load().statePull("/w", "/d")).rejects.toThrow(
      "not a Backblaze bucket name",
    )
    expect(exec).not.toHaveBeenCalled()
  })
})

// `provision` checks a plan and applies it later, and another plan may be made in between, from
// another terminal or by the same process. What was checked is what must be applied.
describe("the saved plan", () => {
  let saved: Array<{ file: string; othersMayOpen: boolean }>
  let applied: string[]

  // A stand-in terraform that keeps a plan where the real one does: in the file it is told.
  const terraform = (
    command: string,
    { cwd, env }: { cwd: string; env: Record<string, string> },
  ): string => {
    const file = (argument: RegExp): string | undefined => {
      const name = command.match(argument)?.[1]
      return name && path.resolve(cwd, name)
    }
    const out = file(/--out="?([^\s"]+)/)
    const shown = file(/terraform show -json "?([^\s"]+)/)
    const toApply = file(/terraform apply "?([^\s"]+)/)
    if (out) {
      writeFileSync(out, JSON.stringify({ plannedBy: env.TF_VAR_run }))
      const { mode } = statSync(path.dirname(out))
      saved.push({ file: out, othersMayOpen: (mode & 0o077) !== 0 })
    }
    if (toApply) {
      const { plannedBy } = JSON.parse(readFileSync(toApply, "utf8"))
      applied.push(`${env.TF_VAR_run} applied the plan of ${plannedBy}`)
    }
    return shown ? readFileSync(shown, "utf8") : ""
  }

  let cwd: string

  beforeEach(() => {
    cwd = mkdtempSync(path.join(tmpdir(), "terraform-test-"))
    saved = []
    applied = []
  })

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  /** Every order in which `first` commands of one run and `second` of another can happen. */
  const orders = (first: number, second: number): string[][] => [
    ...(first + second === 0 ? [[]] : []),
    ...(first ? orders(first - 1, second).map((o) => ["first", ...o]) : []),
    ...(second ? orders(first, second - 1).map((o) => ["second", ...o]) : []),
  ]

  /** The next command a run starts: `started` gives what lets Terraform carry it out. */
  const nextCommand = () => {
    let start!: (carryOut: () => void) => void
    const started = new Promise<() => void>((resolve) => (start = resolve))
    return { start, started }
  }

  it.each([
    ["two terminals", () => [load(), load()]],
    ["one process", () => Array(2).fill(load())],
  ])(
    "is the one each run checked, in all 20 orders of two runs in %s",
    async (_where, packages) => {
      // Each run starts Terraform three times: to plan, to show the plan and to apply it.
      const all = orders(3, 3)
      expect(all).toHaveLength(20)
      for (const order of all) {
        applied = []
        const checked: string[] = []
        const next: Record<string, ReturnType<typeof nextCommand>> = {
          first: nextCommand(),
          second: nextCommand(),
        }
        exec.mockImplementation(
          (command: string, options: Parameters<typeof terraform>[1]) =>
            new Promise((resolve) => {
              next[options.env.TF_VAR_run].start(() =>
                resolve(terraform(command, options)),
              )
            }),
        )
        const [first, second] = packages()
        const start = async (
          run: string,
          { plan, applyPlan }: typeof first,
        ) => {
          const result = await plan({ run }, cwd)
          const { plannedBy } = result as { plannedBy?: string }
          checked.push(`${run} checked the plan of ${plannedBy}`)
          await applyPlan(result, { run }, cwd)
        }
        const runs: Record<string, Promise<void>> = {
          first: start("first", first),
          second: start("second", second),
        }
        for (const run of order) {
          const carryOut = await Promise.race([
            next[run].started,
            runs[run].then(() => {
              throw new Error(`The ${run} run ended before its next command`)
            }),
          ])
          next[run] = nextCommand()
          carryOut()
        }
        await Promise.race([
          Promise.all(Object.values(runs)),
          ...Object.entries(next).map(async ([run, { started }]) => {
            await started
            throw new Error(`The ${run} run started a fourth command`)
          }),
        ])

        expect({
          order,
          checked: checked.sort(),
          applied: applied.sort(),
        }).toEqual({
          order,
          checked: [
            "first checked the plan of first",
            "second checked the plan of second",
          ],
          applied: [
            "first applied the plan of first",
            "second applied the plan of second",
          ],
        })
      }
    },
  )

  // It holds the variables and the state, and so passwords.
  describe("can be opened by its owner only, and goes", () => {
    beforeEach(() => exec.mockImplementation(terraform))

    it("when it is applied", async () => {
      const { apply, applyPlan, plan } = load()
      await applyPlan(await plan({ run: "first" }, cwd), { run: "first" }, cwd)
      await apply({ run: "second" }, cwd)

      expect(applied).toEqual([
        "first applied the plan of first",
        "second applied the plan of second",
      ])
      expect(saved.map(({ othersMayOpen }) => othersMayOpen)).toEqual([
        false,
        false,
      ])
      expect(saved.filter(({ file }) => existsSync(file))).toEqual([])
    })

    it("when a run that applies nothing ends, and the plan of another run stays", async () => {
      await load().plan({ run: "first" }, cwd)
      const [endFirstRun] = onExit
      await load().plan({ run: "second" }, cwd)
      const [first, second] = saved.map(({ file }) => file)
      expect([first, second].map(existsSync)).toEqual([true, true])

      endFirstRun()

      expect([path.dirname(first), second].map(existsSync)).toEqual([
        false,
        true,
      ])
    })
  })
})

// Intent (the task's goal): a run that stops at the Proxmox certificate says why and what to do.
describe("a certificate the computer cannot verify", () => {
  // Terraform 1.15.3 with telmate/proxmox 3.0.2-rc10, against test-certificate.sh's stand-ins.
  const failure = (reason: string) =>
    `Planning failed. Terraform encountered an error while generating this plan.\n\nError: error performing http request: Post "https://127.0.0.1:34597/api2/json/access/ticket": tls: failed to verify certificate: x509: ${reason}\n`
  const failWith = (message: string) =>
    exec.mockImplementation(() => Promise.reject(new Error(message)))

  it.each([
    "certificate signed by unknown authority",
    "certificate is valid for 192.0.2.10, not 127.0.0.1",
  ])(
    "keeps Terraform's words (%s) and names the trust step",
    async (reason) => {
      failWith(failure(reason))

      await expect(load().plan(undefined, "/w", "/d")).rejects.toThrow(
        new RegExp(
          `x509: ${reason.replace(/\./g, "\\.")}\n\nThe request above did not reach the Proxmox API.*resources/k8s/README\\.md`,
        ),
      )
    },
  )

  it("adds nothing to a failure of another server or kind", async () => {
    const bucket =
      'Error: Failed to get existing workspaces: Get "https://s3.us-west-004.backblazeb2.com/?list-type=2": tls: failed to verify certificate: x509: certificate signed by unknown authority'
    failWith(bucket)

    await expect(load().statePull("/w", "/d")).rejects.toHaveProperty(
      "message",
      bucket,
    )
  })
})
