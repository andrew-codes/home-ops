// Source: the ask that the trial uses an S3 key for the bucket that may delete
// files and a restic password saved in 1Password, and stops when prune fails.
const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  savedHost: async () => ({ machine: "truenas", address: "192.0.2.5" }),
  withHostKeyPin: async (_hosts: unknown, use: any) => use({ sshArgs: [] }),
}))

import run, { type TrialPorts } from "../counted-backup-trial"

const adminId = "00089ce10183189000000000b"
const newId = "00089ce101831890000000021"
const secrets = ["do-not-print-admin", "do-not-print-new"]
const bucket = "smith-simms-family-truenas"

const world = () => ({
  item: undefined as any,
  commands: [] as string[],
  inputs: [] as string[],
  created: undefined as any,
  deleted: [] as string[],
  hidden: 0,
  saveFails: false,
  nasStatus: 0,
  prunes: true,
})
type World = ReturnType<typeof world>

const json = (body: unknown) => new Response(JSON.stringify(body))

const ports = (w: World): TrialPorts => ({
  fetch: async (input: any, init: any) => {
    const name = String(input).split("/").pop()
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
                  capabilities: w.created.capabilities,
                  buckets: [{ id: "bucket-id", name: bucket }],
                  namePrefix: w.created.namePrefix,
                },
          },
        },
      })
    }
    const body = JSON.parse(init.body)
    if (name === "b2_list_buckets") {
      return json({ buckets: [{ bucketId: "bucket-id" }] })
    }
    if (name === "b2_create_key") {
      w.created = body
      return json({ applicationKeyId: newId, applicationKey: secrets[1] })
    }
    if (name === "b2_delete_key") {
      w.deleted.push(body.applicationKeyId)
      return json({})
    }
    return json({
      files: Array.from({ length: w.hidden }, (_, i) => ({
        fileName: `${body.prefix}ab/pack${i}`,
        action: "hide",
      })),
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
    if (line.startsWith("op item list")) {
      return ok(w.item ? [{ id: "item", title: w.item.title }] : [])
    }
    if (line.startsWith("op item get")) return ok(w.item)
    if (line.startsWith("op read")) {
      return ok(line.endsWith("/id") ? adminId : secrets[0])
    }
    if (line.includes("op item create")) {
      if (w.saveFails) return { status: 1, stdout: "", stderr: "" }
      w.item = JSON.parse(options!.input!)
      return ok({})
    }
    return { status: 1, stdout: "", stderr: "" }
  },
  nas: (args, input) => {
    w.commands.push(args.join(" "))
    w.inputs.push(input)
    if (w.prunes) w.hidden += 2
    return w.nasStatus
  },
})

const config = {
  get: async (name: string) =>
    name === "truenas/health-dir" ? "/mnt/tank/health" : "admin",
} as any

const trial = (w: World) => run(config, undefined, undefined, ports(w))

beforeEach(() => {
  info.mockClear()
  process.env.OP_VAULT = "vault"
  process.env.B2_ADMIN_KEY_ID_REF = "op://v/admin/id"
  process.env.B2_ADMIN_KEY_REF = "op://v/admin/key"
})

describe("nx run truenas:counted-backup-trial", () => {
  it("makes one limited key and a password, saves them and keeps them out of sight", async () => {
    const w = world()
    await trial(w)
    await trial(w)

    expect(w.created).toMatchObject({
      bucketIds: ["bucket-id"],
      namePrefix: "counted/",
      capabilities: [
        "deleteFiles",
        "listAllBucketNames",
        "listBuckets",
        "listFiles",
        "readFiles",
        "writeFiles",
      ],
    })
    // Saved once, and the second run used what the first saved.
    expect(w.commands.filter((c) => c.includes("op item create"))).toHaveLength(
      1,
    )
    const [first, second] = w.inputs.map((input) => JSON.parse(input))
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
    expect(info).toHaveBeenCalledWith("TRIAL PASSED")
  })

  it("deletes the new key and reaches no NAS when 1Password does not save it", async () => {
    const w = { ...world(), saveFails: true }

    await expect(trial(w)).rejects.toThrow("did not save")
    expect(w.deleted).toEqual([newId])
    expect(w.inputs).toEqual([])
  })

  it.each([
    ["the run on the NAS fails", { nasStatus: 1 }, "exited 1"],
    ["prune deletes nothing", { prunes: false }, "no data that prune deleted"],
  ])("fails when %s", async (_name, over, reason) => {
    await expect(trial({ ...world(), ...over })).rejects.toThrow(reason)
    expect(info).not.toHaveBeenCalledWith("TRIAL PASSED")
  })
})
