// Source: the choice to stop the counted backup trial and remove its leftovers
// with one command, which touches nothing else.
const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))
jest.mock("@ha/ssh-public-keys", () => ({
  savedHost: async () => ({ machine: "truenas", address: "192.0.2.5" }),
  withHostKeyPin: async (_hosts: unknown, use: any) =>
    use({ ownConnectionArgs: ["-o", "ControlPath=none"], sshArgs: [] }),
}))

import run, { type RemovePorts } from "../counted-backup-trial-remove"

const keyName = "smith-simms-truenas-counted-2cb8798c"
const keyId = "004aaaaaaaaaaaa0000000016"
const secret = "do-not-print-admin"
const hex = (digit: string) => digit.repeat(64)
const night = "counted/failed-attempt-trial"
const version = (fileName: string, fileId: string, over = {}) => ({
  fileName,
  fileId,
  action: "upload",
  contentLength: 400,
  uploadTimestamp: Date.UTC(2027, 0, 1, 15),
  ...over,
})
const trialKey = {
  keyName,
  applicationKeyId: keyId,
  namePrefix: "counted/",
  bucketIds: ["bucket-id"],
}

const world = (over: { nas?: number } = {}) => {
  const w = {
    changes: [] as string[],
    input: "",
    rules: [{ daysFromHidingToDeleting: 3 }] as unknown[],
    /** Backblaze says yes to a delete and keeps the thing. */
    deaf: false,
    ruleChanges: false,
    files: [
      version(`${night}/config`, "1"),
      version(`${night}/data/ab/${hex("a")}`, "2", { action: "hide" }),
      version("gaming-pc/keep", "3"),
    ],
    keys: [
      {
        ...trialKey,
        keyName: "smith-simms-family-truenas-sync",
        applicationKeyId: "other",
      },
      { ...trialKey },
    ],
    items: [
      { id: "a", title: "truenas-counted-backups" },
      { id: "b", title: `truenas-counted-backups request ${keyName}` },
      { id: "c", title: "truenas" },
    ],
    savedKeyId: keyId,
  }
  const ports: RemovePorts = {
    fetch: async (input: any, init: any) => {
      const name = String(input).split("/").pop()!
      const body = init.body ? JSON.parse(init.body) : {}
      const json = (value: unknown) => new Response(JSON.stringify(value))
      if (name === "b2_authorize_account") {
        return json({
          accountId: "account",
          authorizationToken: "token",
          apiInfo: {
            storageApi: {
              apiUrl: "https://api004.backblazeb2.com",
              allowed: { capabilities: [], buckets: null, namePrefix: null },
            },
          },
        })
      }
      if (name === "b2_list_buckets") {
        return json({
          buckets: [{ bucketId: "bucket-id", lifecycleRules: w.rules }],
        })
      }
      if (name === "b2_list_file_versions") {
        return json({
          files: w.files.filter((f) => f.fileName.startsWith(body.prefix)),
        })
      }
      if (name === "b2_delete_file_version") {
        w.changes.push(`file ${body.fileName}`)
        if (!w.deaf) w.files = w.files.filter((f) => f.fileId !== body.fileId)
        if (w.ruleChanges) w.rules = []
        return json({})
      }
      if (name === "b2_list_keys") return json({ keys: w.keys })
      if (name === "b2_delete_key") {
        w.changes.push(`key ${body.applicationKeyId}`)
        w.keys = w.keys.filter(
          (k) => k.applicationKeyId !== body.applicationKeyId,
        )
        return json({})
      }
      throw new Error(`unexpected ${name}`)
    },
    run: (command, args) => {
      let stdout = ""
      if (command === "op" && args[1] === "get") {
        stdout = JSON.stringify({
          fields:
            args[2] === "a"
              ? [{ label: "s3-key-id", value: w.savedKeyId }]
              : [
                  { label: "key-id", value: "000id" },
                  { label: "password", value: secret },
                ],
        })
      } else if (command === "op" && args[1] === "list") {
        stdout = JSON.stringify(w.items)
      } else if (command === "op") {
        w.changes.push(`item ${args[2]} ${args.at(-1)}`)
        w.items = w.items.filter((i) => i.id !== args[2])
      }
      return { status: 0, stdout, stderr: "" }
    },
    nas: (_args, input) => {
      w.changes.push("nas")
      w.input = input
      return over.nas ?? 0
    },
  }
  return { w, ports }
}

const configurationApi = { get: async () => "ssh-ed25519 AAAA" } as any

describe("removing the counted backup trial", () => {
  beforeEach(() => {
    process.env.OP_VAULT = "home-ops"
    info.mockClear()
  })

  const remove = (ports: RemovePorts) =>
    run(configurationApi, undefined, undefined, ports)

  it("removes the trial's files, key and items, the NAS first, and reads it back", async () => {
    const { w, ports } = world()
    await remove(ports)

    expect(w.changes).toEqual([
      "nas",
      `file ${night}/config`,
      `file ${night}/data/ab/${hex("a")}`,
      `key ${keyId}`,
      "item a --archive",
      "item b --archive",
    ])
    expect(JSON.parse(w.input)).toEqual({ keyId })
    const said = info.mock.calls.join("\n")
    expect(said).not.toContain(secret)
    expect(said).toContain('"daysFromHidingToDeleting":3')
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining("REMOVED"))
  })

  it("changes nothing in Backblaze or 1Password when the NAS part stops", async () => {
    const { w, ports } = world({ nas: 1 })

    await expect(remove(ports)).rejects.toThrow("were not changed")
    expect(w.changes).toEqual(["nas"])
  })

  it("changes nothing anywhere when something may not be the trial's", async () => {
    type World = ReturnType<typeof world>["w"]
    const add =
      (fileName: string, more = {}) =>
      (w: World) => {
        w.files.push(version(fileName, "9", more))
      }
    const foreign: ((w: World) => void)[] = [
      add(`${night}/notes.txt`),
      add(`${night}/keys/${hex("b")}`, {
        uploadTimestamp: Date.UTC(2026, 11, 31),
      }),
      add(`${night}/keys/${hex("b")}`, {
        uploadTimestamp: Date.UTC(2027, 0, 2),
      }),
      add(`${night}/keys/${hex("b")}`, { action: "start" }),
      add(`${night}/keys/${hex("b")}`, { contentLength: 20_000_000 }),
      add("counted/gaming-pc-trial/config"),
      (w) => (w.keys[1].applicationKeyId = "004another"),
      (w) => (w.keys[1].namePrefix = ""),
      (w) => (w.keys[1].bucketIds = ["another"]),
      (w) => (w.keys[1].keyName = "renamed"),
      (w) => w.keys.push({ ...trialKey, applicationKeyId: "004another" }),
      (w) => w.items.push({ id: "d", title: "truenas-counted-backups" }),
      // Nothing but its ending tells a saved ID apart once the key is gone.
      (w) => {
        w.savedKeyId = "004bbbbbbbbbbbb0000000099"
        w.keys = []
      },
    ]
    for (const make of foreign) {
      const { w, ports } = world()
      make(w)

      await expect(remove(ports)).rejects.toThrow("Nothing changed")
      expect(w.changes).toEqual([])
    }

    process.env.OP_VAULT = "Private"
    const { w, ports } = world()
    await expect(remove(ports)).rejects.toThrow("OP_VAULT=home-ops")
    expect(w.changes).toEqual([])
  })

  it("fails when a thing is still there, or the lifecycle rules changed", async () => {
    const deaf = world()
    deaf.w.deaf = true
    await expect(remove(deaf.ports)).rejects.toThrow("still holds files")

    const changed = world()
    changed.w.ruleChanges = true
    await expect(remove(changed.ports)).rejects.toThrow("lifecycle rules")
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining("REMOVED"))
  })

  // Bounded check: every set of the objects below, the trial's and not.
  it("removes the trial's own objects and no other, whatever else is there", async () => {
    const all = world().w
    const files = [
      ...all.files,
      version("counted/gaming-pc-trial-2/x", "5"),
      version(`${night}/notes.txt`, "6"),
    ]
    const keys = [
      ...all.keys,
      { ...trialKey, keyName: `${keyName}0`, applicationKeyId: "lookalike" },
      { ...trialKey, applicationKeyId: "004another" },
    ]
    const items = all.items
    const pool: object[] = [...files, ...keys, ...items]
    for (let set = 0; set < 2 ** pool.length; set++) {
      const there = new Set(pool.filter((_, i) => set & (1 << i)))
      const { w, ports } = world()
      w.files = files.filter((f) => there.has(f))
      w.keys = keys.filter((k) => there.has(k))
      w.items = items.filter((i) => there.has(i))
      const own = w.keys.filter((k) => k.keyName === keyName)
      const refused =
        w.files.some((f) => f.fileId === "6") ||
        own.some((k) => k.applicationKeyId !== keyId) ||
        (own.length > 0 && !w.items.some((i) => i.id === "a"))
      const expected = refused
        ? []
        : [
            "nas",
            ...w.files
              .filter((f) => f.fileName.startsWith(`${night}/`))
              .map((f) => `file ${f.fileName}`),
            ...own.map(() => `key ${keyId}`),
            ...w.items
              .filter((i) => i.id === "a" || i.id === "b")
              .map((i) => `item ${i.id} --archive`),
          ]

      await remove(ports).catch((error) => {
        if (!refused) throw error
      })

      expect({ set, changes: w.changes }).toEqual({ set, changes: expected })
    }
  }, 120000)
})
