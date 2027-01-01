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
const secret = "do-not-print-admin"

const world = (over: { nas?: number } = {}) => {
  const w = {
    changes: [] as string[],
    files: [
      {
        fileName: "counted/failed-attempt-trial/config",
        fileId: "1",
        action: "upload",
      },
      {
        fileName: "counted/failed-attempt-trial/data/a",
        fileId: "2",
        action: "hide",
      },
      { fileName: "gaming-pc/keep", fileId: "3", action: "upload" },
    ],
    keys: [
      { keyName: "smith-simms-family-truenas-sync", applicationKeyId: "other" },
      { keyName, applicationKeyId: "trial" },
    ],
    items: [
      { id: "a", title: "truenas-counted-backups" },
      { id: "b", title: `truenas-counted-backups request ${keyName}` },
      { id: "c", title: "truenas" },
    ],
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
        return json({ buckets: [{ bucketId: "bucket-id" }] })
      }
      if (name === "b2_list_file_versions") {
        return json({
          files: w.files.filter((f) => f.fileName.startsWith(body.prefix)),
        })
      }
      if (name === "b2_delete_file_version") {
        w.changes.push(`file ${body.fileName}`)
        w.files = w.files.filter((f) => f.fileId !== body.fileId)
        return json({})
      }
      if (name === "b2_list_keys") return json({ keys: w.keys })
      if (name === "b2_delete_key") {
        w.changes.push(`key ${body.applicationKeyId}`)
        return json({})
      }
      throw new Error(`unexpected ${name}`)
    },
    run: (command, args) => {
      let stdout = ""
      if (command === "op" && args[1] === "get") {
        stdout = JSON.stringify({
          fields: [
            { label: "key-id", value: "000id" },
            { label: "password", value: secret },
          ],
        })
      } else if (command === "op" && args[1] === "list") {
        stdout = JSON.stringify(w.items)
      } else if (command === "op") {
        w.changes.push(`item ${args[2]} ${args.at(-1)}`)
      }
      return { status: 0, stdout, stderr: "" }
    },
    nas: () => {
      w.changes.push("nas")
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

  it("removes the trial's files, key and items, the NAS first, and nothing else", async () => {
    const { w, ports } = world()
    await run(configurationApi, undefined, undefined, ports)

    expect(w.changes).toEqual([
      "nas",
      "file counted/failed-attempt-trial/config",
      "file counted/failed-attempt-trial/data/a",
      "key trial",
      "item a --archive",
      "item b --archive",
    ])
    expect(JSON.stringify(info.mock.calls)).not.toContain(secret)
    expect(info).toHaveBeenLastCalledWith(expect.stringContaining("REMOVED"))
  })

  it("changes nothing in Backblaze or 1Password when the NAS part stops", async () => {
    const { w, ports } = world({ nas: 1 })

    await expect(
      run(configurationApi, undefined, undefined, ports),
    ).rejects.toThrow("were not changed")
    expect(w.changes).toEqual(["nas"])
  })

  // Bounded check: every set of the objects below, own and lookalike.
  it("removes the trial's own objects and no other, whatever else is there", async () => {
    const all = world().w
    const files = [
      ...all.files,
      { fileName: "counted/other/x", fileId: "4", action: "upload" },
      {
        fileName: "counted/gaming-pc-trial-2/x",
        fileId: "5",
        action: "upload",
      },
    ]
    const keys = [
      ...all.keys,
      { keyName: `${keyName}0`, applicationKeyId: "l" },
    ]
    const items = [...all.items, { id: "d", title: `${keyName}` }]
    const pool = [...files, ...keys, ...items]
    for (let set = 0; set < 2 ** pool.length; set++) {
      const there = new Set<unknown>(pool.filter((_, i) => set & (1 << i)))
      const { w, ports } = world()
      w.files = files.filter((f) => there.has(f))
      w.keys = keys.filter((k) => there.has(k))
      w.items = items.filter((i) => there.has(i))
      const expected = [
        "nas",
        ...w.files
          .filter((f) =>
            /^counted\/(gaming-pc|failed-attempt)-trial\//.test(f.fileName),
          )
          .map((f) => `file ${f.fileName}`),
        ...w.keys.filter((k) => k.keyName === keyName).map(() => "key trial"),
        ...w.items
          .filter((i) => i.id === "a" || i.id === "b")
          .map((i) => `item ${i.id} --archive`),
      ]

      await run(configurationApi, undefined, undefined, ports)

      expect(w.changes).toEqual(expected)
    }
  }, 60000)
})
