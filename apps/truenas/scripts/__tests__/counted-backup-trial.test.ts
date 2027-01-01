// Source: the ask that the trial uses an S3 key for the bucket that may delete
// files and a restic password saved in 1Password, and stops when prune fails.
const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  savedHost: async () => ({ machine: "truenas", address: "192.0.2.5" }),
  withHostKeyPin: async (_hosts: unknown, use: any) =>
    use({ ownConnectionArgs: ["-o", "ControlPath=none"], sshArgs: [] }),
}))

import run, { type TrialPorts } from "../counted-backup-trial"

const adminId = "00089ce10183189000000000b"
const newId = "00089ce101831890000000021"
const secrets = ["do-not-print-admin", "do-not-print-new"]
const bucket = "smith-simms-family-truenas"

const world = () => ({
  item: undefined as any,
  // The titles of the items that record an asked-for key.
  requests: [] as string[],
  // What was run and asked for, in order.
  commands: [] as string[],
  inputs: [] as any[],
  created: undefined as any,
  deleted: [] as string[],
  leftKeys: [] as { keyName: string }[],
  hidden: ["ab/old"],
  save: "ok" as "ok" | "fails" | "reply lost",
  scope: {} as Record<string, unknown>,
  signs: true,
  preflight: 0,
  provisioned: false,
  // The trial folders the NAS has a task for, and those the bucket holds files in.
  folders: [] as string[],
  occupied: [] as string[],
  createAnswers: true,
  listed: true,
  nasStatus: 0,
  prunes: true,
})
type World = ReturnType<typeof world>

const json = (body: unknown) => new Response(JSON.stringify(body))

const ports = (w: World): TrialPorts => ({
  fetch: async (input: any, init: any) => {
    const name = String(input).split("/").pop()!
    w.commands.push(name)
    if (name === "b2_authorize_account") {
      const admin = Buffer.from(init.headers.Authorization.slice(6), "base64")
        .toString()
        .startsWith(adminId)
      return json({
        accountId: "account",
        authorizationToken: "token",
        apiInfo: {
          storageApi: {
            apiUrl: "https://api004.backblazeb2.com",
            s3ApiUrl: "https://s3.us-west-004.backblazeb2.com",
            allowed: admin
              ? { capabilities: [], buckets: null, namePrefix: null }
              : {
                  capabilities: [
                    "deleteFiles",
                    "listAllBucketNames",
                    "listBuckets",
                    "listFiles",
                    "readFiles",
                    "writeFiles",
                  ],
                  buckets: [{ id: "bucket-id", name: bucket }],
                  namePrefix: "counted/",
                  ...w.scope,
                },
          },
        },
      })
    }
    const body = JSON.parse(init.body)
    if (name === "b2_list_buckets") {
      return json({ buckets: [{ bucketId: "bucket-id" }] })
    }
    if (name === "b2_list_keys") {
      return json({
        keys: w.leftKeys.map((k) => ({ ...k, applicationKeyId: newId })),
      })
    }
    if (name === "b2_create_key") {
      w.created = body
      if (w.listed) w.leftKeys.push({ keyName: body.keyName })
      if (!w.createAnswers) return new Response("{}", { status: 500 })
      return json({ applicationKeyId: newId, applicationKey: secrets[1] })
    }
    if (name === "b2_delete_key") {
      w.deleted.push(body.applicationKeyId)
      return json({})
    }
    if (body.maxFileCount === 1) {
      return json({
        files: w.occupied.includes(body.prefix)
          ? [{ fileName: `${body.prefix}config`, action: "upload" }]
          : [],
      })
    }
    return json({
      // Newest first, as Backblaze lists them: each pack was uploaded again
      // after the delete that hid its first upload.
      files: w.hidden.flatMap((pack) =>
        [
          ["upload", "again"],
          ["hide", "hide"],
          // An upload that was never finished.
          ["start", "start"],
          ["upload", "upload"],
        ].map(([action, id]) => ({
          fileName: `${body.prefix}${pack}`,
          fileId: `${id}-of-${pack}`,
          action,
        })),
      ),
    })
  },
  run: (command, args, options) => {
    const line = [command, ...args].join(" ")
    w.commands.push(line)
    const ok = (stdout: unknown) => ({
      status: 0,
      stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
      stderr: "",
    })
    const failed = { status: 1, stdout: "", stderr: "" }
    if (command === "ssh-keygen") return w.signs ? ok("") : failed
    if (line.startsWith("op item list")) {
      return ok([
        ...(w.item ? [{ id: "item", title: w.item.title }] : []),
        ...w.requests.map((title) => ({ id: "request", title })),
      ])
    }
    if (line.startsWith("op item get")) return ok(w.item)
    if (line.startsWith("op read")) {
      return ok(line.endsWith("/id") ? adminId : secrets[0])
    }
    if (line.startsWith("op item create")) {
      w.requests.push(args[args.indexOf("--title") + 1])
      return ok({})
    }
    if (line.includes("op item create")) {
      if (w.save !== "fails") w.item = JSON.parse(options!.input!)
      return w.save === "ok" ? ok({}) : failed
    }
    return failed
  },
  nas: (args, input) => {
    const settings = JSON.parse(input)
    const preflight = settings.mode === "preflight"
    w.commands.push(
      `ssh ${preflight ? "preflight" : "trial"} ${args.join(" ")}`,
    )
    if (preflight) {
      return {
        status: w.preflight,
        stdout: JSON.stringify({
          bucket,
          provisioned: w.provisioned,
          folders: w.folders,
        }),
      }
    }
    w.inputs.push(settings)
    if (w.prunes) w.hidden.push(`cd/new${w.inputs.length}`)
    return { status: w.nasStatus, stdout: "" }
  },
})

const config = {
  get: async (name: string) =>
    name === "truenas/health-dir" ? "/mnt/tank/health" : "admin",
} as any

const trial = (w: World) => run(config, undefined, undefined, ports(w))
const at = (w: World, start: string) =>
  w.commands.findIndex((c) => c.startsWith(start))
const passed = expect.stringMatching(/^TRIAL PASSED/)

beforeEach(() => {
  info.mockClear()
  process.env.OP_VAULT = "vault"
  process.env.B2_ADMIN_KEY_ID_REF = "op://v/admin/id"
  process.env.B2_ADMIN_KEY_REF = "op://v/admin/key"
})

describe("nx run truenas:counted-backup-trial", () => {
  it("signs in first, saves one limited key and password, then runs and keeps them out of sight", async () => {
    const w = world()
    await trial(w)

    const order = [
      "ssh-keygen -Y sign",
      "ssh preflight",
      "op read",
      "op item create --category",
      "b2_create_key",
      "sh -c cat | op item create",
      "op item get",
      "ssh trial",
    ].map((start) => at(w, start))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(order).not.toContain(-1)
    expect(w.commands[at(w, "ssh preflight")]).toMatch(
      /ControlPath=none .*IdentitiesOnly=yes .*-i \S+login\.pub admin@192\.0\.2\.5/,
    )
    expect(w.created).toMatchObject({
      bucketIds: ["bucket-id"],
      namePrefix: "counted/",
    })

    await trial(w)

    // Saved once, and the second run used what the first saved.
    expect(
      w.commands.filter((c) => c.includes("cat | op item create")),
    ).toHaveLength(1)
    const [first, second] = w.inputs
    expect(second).toEqual(first)
    expect(first).toMatchObject({
      bucket,
      region: "us-west-004",
      restoreDir: "/mnt/tank/health/counted-backup-trial",
    })
    expect(first.password.length).toBeGreaterThan(30)
    const shown = [...w.commands, ...info.mock.calls.map(String)].join("\n")
    for (const secret of [...secrets, first.password]) {
      expect(shown).not.toContain(secret)
    }
    expect(info).toHaveBeenCalledWith(passed)
    // This run's hidden pack with its stored version, not one hidden before it.
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining("cd/new1 upload-of-cd/new1"),
    )
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining("ab/old"))
  })

  it.each([
    ["does not save the item", "fails" as const],
    ["saves it and loses the reply", "reply lost" as const],
  ])(
    "keeps the new key and runs nothing when 1Password %s",
    async (_name, save) => {
      const w = { ...world(), save }

      await expect(trial(w)).rejects.toThrow(/0021, named .* was kept/)
      expect(w.deleted).toEqual([])
      expect(w.inputs).toEqual([])
    },
  )

  it("makes no second key while an unsaved one is left", async () => {
    const w = { ...world(), save: "fails" as "fails" | "ok" }
    await expect(trial(w)).rejects.toThrow("was kept")
    w.save = "ok"

    await expect(trial(w)).rejects.toThrow("never saved")
    expect(w.commands.filter((c) => c === "b2_create_key")).toHaveLength(1)
  })

  it("runs nothing with a saved key that has a wider scope", async () => {
    const w = world()
    await trial(w)
    w.scope = { namePrefix: null }

    await expect(trial(w)).rejects.toThrow("not limited as the trial needs")
    expect(w.inputs).toHaveLength(1)
  })

  it.each([
    ["the signing request is refused", { signs: false }, "signing request"],
    ["the preflight fails", { preflight: 1 }, "preflight on the NAS exited 1"],
    [
      "the NAS holds the trial and 1Password does not",
      { provisioned: true },
      "has no item",
    ],
  ])("creates nothing when %s", async (_name, over, reason) => {
    const w = { ...world(), ...over }

    await expect(trial(w)).rejects.toThrow(reason)
    expect(w.commands).not.toContain("b2_create_key")
    expect(w.inputs).toEqual([])
  })

  it.each([
    ["is listed, and deletes it", true, /is deleted again/, [newId]],
    ["is not listed yet", false, /Do not run this again/, []],
  ])(
    "reconciles a key that Backblaze does not answer for when it %s",
    async (_name, listed, reason, deleted) => {
      const w = { ...world(), createAnswers: false, listed }

      await expect(trial(w)).rejects.toThrow(reason)
      expect(w.deleted).toEqual(deleted)
      expect(w.inputs).toEqual([])

      // Whatever Backblaze lists by then, the next run asks for no second key.
      w.createAnswers = true
      w.leftKeys = []
      await expect(trial(w)).rejects.toThrow("never saved")
      expect(w.commands.filter((c) => c === "b2_create_key")).toHaveLength(1)
    },
  )

  it.each(["gaming-pc-trial", "failed-attempt-trial"])(
    "leaves a %s folder that already holds files alone",
    async (name) => {
      const w = { ...world(), occupied: [`counted/${name}/`] }

      await expect(trial(w)).rejects.toThrow("already holds files")
      expect(w.inputs).toEqual([])

      w.folders = [`counted/${name}`]
      await trial(w)
      expect(w.inputs).toHaveLength(1)
    },
  )

  it.each([
    ["the run on the NAS fails", { nasStatus: 1 }, "exited 1"],
    ["prune deletes nothing", { prunes: false }, "no data that prune deleted"],
    [
      "only the failed night fails",
      { nasStatus: 2 },
      "does not leave exactly the last 4",
    ],
  ])("fails when %s", async (_name, over, reason) => {
    await expect(trial({ ...world(), ...over })).rejects.toThrow(reason)
    expect(info).not.toHaveBeenCalledWith(passed)
  })
})
