import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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

beforeEach(() => {
  for (const key of Object.keys(item)) delete item[key]
  fillItem()
  reads = 0
  rejects.clear()
  // The command's stdout, which `throwIfError` is mocked to hand back unchanged.
  exec.mockImplementation(() => "{}")
})

describe("terraform backend", () => {
  it("inits against the bucket without prompting, then plans and applies", async () => {
    await load().apply({ vmId: 1 }, "/work", "/data")

    const [command, options] = exec.mock.calls[0]
    expect(command).toBe(
      'terraform init --upgrade && terraform plan --out=terraform.plan && terraform apply "terraform.plan"',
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
      (t: ReturnType<typeof load>) => t.applyPlan(undefined, "/w", "/d"),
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

// `provision` checks a plan and applies it later, and `plan` may run from another terminal of the
// same clone in between. What was checked is what must be applied.
describe("the saved plan", () => {
  let folder: string
  let onExit: Array<() => void>
  let applied: string[]

  // A stand-in terraform that keeps a plan where the real one does: in the file it is told.
  const terraform = (
    command: string,
    { cwd, env }: { cwd: string; env: Record<string, string> },
  ): string => {
    const file = (argument: RegExp): string | undefined => {
      const name = command.match(argument)?.[1]
      return name && path.join(cwd, name)
    }
    const out = file(/--out=(\S+)/)
    const shown = file(/terraform show -json (\S+)/)
    const toApply = file(/terraform apply "?([^\s"]+)/)
    if (out) writeFileSync(out, JSON.stringify({ plannedBy: env.TF_VAR_run }))
    if (toApply) {
      const { plannedBy } = JSON.parse(readFileSync(toApply, "utf8"))
      applied.push(`${env.TF_VAR_run} applied the plan of ${plannedBy}`)
    }
    return shown ? readFileSync(shown, "utf8") : ""
  }

  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "terraform-plan-"))
    applied = []
    onExit = []
    jest.spyOn(process, "once").mockImplementation(((
      event: string,
      handler: () => void,
    ) => {
      if (event === "exit") onExit.push(handler)
      return process
    }) as typeof process.once)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(folder, { recursive: true, force: true })
  })

  /** Every order in which `first` commands of one run and `second` of another can happen. */
  const orders = (first: number, second: number): string[][] => [
    ...(first + second === 0 ? [[]] : []),
    ...(first ? orders(first - 1, second).map((o) => ["first", ...o]) : []),
    ...(second ? orders(first, second - 1).map((o) => ["second", ...o]) : []),
  ]

  it("is the one each run checked, in all 20 orders of two runs in one clone", async () => {
    // Each run starts Terraform three times: to plan, to show the plan and to apply it.
    const all = orders(3, 3)
    expect(all).toHaveLength(20)
    for (const order of all) {
      applied = []
      const checked: string[] = []
      const waiting: Record<string, (() => void) | undefined> = {}
      exec.mockImplementation(
        (command: string, options: Parameters<typeof terraform>[1]) =>
          new Promise((resolve) => {
            waiting[options.env.TF_VAR_run] = () =>
              resolve(terraform(command, options))
          }),
      )
      const runs = ["first", "second"].map(async (run) => {
        const { plan, applyPlan } = load()
        const { plannedBy } = (await plan({ run }, folder)) as {
          plannedBy?: string
        }
        checked.push(`${run} checked the plan of ${plannedBy}`)
        await applyPlan({ run }, folder)
      })
      for (const run of order) {
        while (!waiting[run]) await new Promise(setImmediate)
        const proceed = waiting[run]
        waiting[run] = undefined
        proceed()
      }
      await Promise.all(runs)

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
  })

  // It holds the variables, and so the Proxmox password.
  it("goes when its run ends, and the plan of another run stays", async () => {
    exec.mockImplementation(terraform)
    await load().plan({ run: "first" }, folder)
    const [firstPlan] = readdirSync(folder)
    const [endFirstRun] = onExit
    await load().plan({ run: "second" }, folder)
    expect(readdirSync(folder)).toHaveLength(2)

    endFirstRun()

    expect(readdirSync(folder)).toHaveLength(1)
    expect(readdirSync(folder)).not.toContain(firstPlan)
  })
})
