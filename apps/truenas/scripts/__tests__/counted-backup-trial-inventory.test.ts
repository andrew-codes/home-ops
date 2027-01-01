// Source: the choice to verify ownership first and remove only confirmed leftovers
// of the counted backup trial.
import { createHash } from "node:crypto"

const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  savedHost: async () => ({ machine: "truenas", address: "192.0.2.5" }),
  withHostKeyPin: async (_hosts: unknown, use: any) =>
    use({ ownConnectionArgs: ["-o", "ControlPath=none"], sshArgs: [] }),
}))

import run, { type InventoryPorts } from "../counted-backup-trial-inventory"

const keyName = "smith-simms-truenas-counted-2cb8798c"
const keyId = "004aaaaaaaaaaaa0000000016"
const secrets = ["secret-admin", "secret-key", "secret-restic"]
const night = "counted/failed-attempt-trial"

const version = (fileName: string, fileId: string, action = "upload") => ({
  fileName,
  fileId,
  action,
  contentLength: 1,
  uploadTimestamp: 0,
})
// A name's versions come newest first.
const listed = [
  version(`${night}/config`, "current"),
  version(`${night}/config`, "older"),
  version(`${night}/index/a`, "marker", "hide"),
  version(`${night}/index/a`, "hidden"),
  version(`${night}/notes.txt`, "notes"),
  version("counted/other/config", "other-folder"),
]
const trialKey = {
  keyName,
  applicationKeyId: keyId,
  capabilities: ["listFiles", "deleteFiles"],
  namePrefix: "counted/",
  bucketIds: ["b"],
}

/** `broken` names the outside call that fails, by its number. */
const world = (broken = 0) => {
  const calls: string[] = []
  const w = {
    keys: [trialKey],
    files: listed,
    opened: true,
    nasStatus: 0,
    sent: {} as any,
  }
  const argsOfOp: string[][] = []
  let count = 0
  const call = (what: string) => {
    calls.push(what)
    return ++count === broken
  }
  const ports: InventoryPorts = {
    fetch: async (input: any) => {
      const name = String(input).split("/").pop()!
      const failed = call(name)
      const answers: Record<string, unknown> = {
        b2_authorize_account: {
          accountId: "account",
          authorizationToken: "token",
          apiInfo: {
            storageApi: {
              apiUrl: "https://api004.backblazeb2.com",
              allowed: { capabilities: [], buckets: null, namePrefix: null },
            },
          },
        },
        b2_list_buckets: {
          buckets: [{ bucketId: "b", lifecycleRules: ["three days"] }],
        },
        b2_list_keys: {
          keys: [...w.keys, { keyName: "another", applicationKeyId: "other" }],
        },
        b2_list_file_versions: { files: w.files },
      }
      if (!(name in answers)) throw new Error(`unexpected ${name}`)
      return new Response(
        failed ? secrets.join() : JSON.stringify(answers[name]),
        { status: failed ? 500 : 200 },
      )
    },
    run: (command, args) => {
      const verb = `${command} ${args[0]} ${args[1]}`
      const failed = call(verb)
      if (command === "op") argsOfOp.push(args)
      const answers: Record<string, unknown> = {
        "op account get": { id: "the-account" },
        "op vault get": { id: "the-vault" },
        "op item list": [
          { id: "a", title: "truenas-counted-backups", version: 1 },
          { id: "c", title: "truenas" },
        ],
        "op item get": {
          fields: (args[2] === "a"
            ? [
                ["s3-key-id", keyId],
                ["s3-key", secrets[1]],
                ["restic-password", secrets[2]],
              ]
            : [
                ["key-id", "000id"],
                ["password", secrets[0]],
              ]
          ).map(([label, value]) => ({ label, value })),
        },
      }
      if (command === "op" && !(verb in answers)) {
        throw new Error(`unexpected ${verb}`)
      }
      return {
        status: failed ? 1 : 0,
        stdout: failed ? secrets.join() : JSON.stringify(answers[verb]),
        stderr: failed ? secrets.join() : "",
      }
    },
    nas: (_args, input) => {
      w.sent = JSON.parse(input)
      const failed = call("nas")
      // A run that ignored the status would take this for the answer.
      return {
        status: failed ? 1 : w.nasStatus,
        stdout: JSON.stringify({
          repository: { opened: w.opened, files: ["config", "index/a"] },
        }),
      }
    },
  }
  return { calls, ports, w, argsOfOp }
}

/** The printed lines, each read back by its name. */
const printed = (): Record<string, any> =>
  Object.fromEntries(
    String(info.mock.calls[0][0])
      .split("\n")
      .map((line) => {
        const colon = line.indexOf(": ")
        return [line.slice(0, colon), JSON.parse(line.slice(colon + 2))]
      }),
  )
const digest = (files: typeof listed) =>
  createHash("sha256")
    .update(
      files
        .map((f) => `${f.fileName}\n${f.fileId}\n${f.action}\n`)
        .sort()
        .join(""),
    )
    .digest("hex")

const configurationApi = { get: async () => "ssh-ed25519 AAAA" } as any

describe("the counted backup trial's inventory", () => {
  beforeEach(() => {
    process.env.OP_VAULT = "home-ops"
    info.mockClear()
  })

  const inventory = (ports: InventoryPorts) =>
    run(configurationApi, undefined, undefined, ports)

  it("prints what ties each thing to the trial, and no secret", async () => {
    const { ports, w, argsOfOp } = world()
    await inventory(ports)

    expect(w.sent.openRepository).toBe(true)
    for (const args of argsOfOp.slice(1)) {
      expect(args.join(" ")).toContain("--account the-account")
    }
    for (const args of argsOfOp.filter((a) => a[0] === "item")) {
      expect(args.join(" ")).toContain("--vault the-vault")
    }
    const found = printed()
    expect(found.onePassword.items.map((i: any) => i.id)).toEqual(["a"])
    expect(found.keys).toEqual([
      expect.objectContaining({ isSavedId: true, onlyThisBucket: true }),
    ])
    // Only a name's newest upload is compared with the opened repository.
    expect(found["failed-attempt-trial/config upload"]).toMatchObject({
      versions: 2,
      inRepository: 1,
      not: 0,
    })
    expect(found["failed-attempt-trial/index upload"]).toMatchObject({
      inRepository: 0,
      not: 0,
    })
    expect(found["failed-attempt-trial/notes.txt upload"]).toMatchObject({
      not: 1,
    })
    expect(found["other/config upload"]).toMatchObject({ not: 1 })
    expect(found.versions.count).toBe(listed.length)
    expect(found.versions.digest).toBe(digest(listed))
    expect(found.versions.otherNames).toContain(`${night}/notes.txt`)
    // The run that keeps only the end of the output still has all of it.
    expect(String(info.mock.calls[0][0]).split("\n").at(-1)).toMatch(
      /^onePassword: /,
    )
    const said = info.mock.calls.join()
    for (const secret of [...secrets, keyId]) {
      expect(said).not.toContain(secret)
    }
    expect(info).toHaveBeenLastCalledWith("NOTHING WAS CHANGED.")
  })

  it("does not open a repository for another key or of more than the trial wrote", async () => {
    const cases: ((w: any) => void)[] = [
      (w) => (w.keys = []),
      (w) => (w.keys = [{ ...trialKey, namePrefix: "" }]),
      (w) => (w.keys = [{ ...trialKey, bucketIds: ["another"] }]),
      (w) => (w.keys = [trialKey, { ...trialKey, applicationKeyId: "004b" }]),
      (w) => (w.files = [{ ...listed[0], contentLength: 20_000_000 }]),
      (w) => (w.files = Array(201).fill(listed[0])),
    ]
    for (const change of cases) {
      const { ports, w } = world()
      change(w)
      w.opened = false
      info.mockClear()

      await inventory(ports)

      expect(w.sent.openRepository).toBe(false)
      const compared = Object.values(printed()).filter((v) => "not" in v)
      for (const group of compared) {
        expect(group).toMatchObject({ inRepository: 0, not: 0 })
      }
    }
  })

  it("names the NAS command that failed and shows nothing it wrote", async () => {
    for (const [status, said] of [
      [14, "exited 14: restic failed."],
      [255, "exited 255."],
    ] as const) {
      const { ports, w } = world()
      w.nasStatus = status

      await expect(inventory(ports)).rejects.toThrow(
        new Error(`The NAS part ${said}`),
      )
    }
  })

  // Bounded check: every outside call of a run, failing in turn.
  it("only reads and prints no secret, whichever call fails", async () => {
    const all = world()
    await inventory(all.ports)
    for (let broken = 1; broken <= all.calls.length; broken++) {
      info.mockClear()
      const { calls, ports } = world(broken)

      const error = await inventory(ports).then(
        () => {
          throw new Error(`call ${broken} failed and the run went on`)
        },
        (failed: Error) => failed.message,
      )

      for (const secret of secrets) {
        expect(error + info.mock.calls.join()).not.toContain(secret)
      }
      // The stand-ins throw on any call that is not one of these reads.
      expect(calls).toEqual(all.calls.slice(0, calls.length))
    }
    expect(
      all.calls.filter((c) => /delete|create|edit|update/.test(c)),
    ).toEqual([])
  })
})
