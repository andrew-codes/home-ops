// Source: the ask to give the NAS a Backblaze key limited to its bucket with what
// a cloud sync needs and without deleteFiles, to prove hiding and syncing on a
// throwaway prefix before the switch, to keep the key in 1Password and never
// print one; and the standing direction that a command Andrew runs sends a
// signing request before it uses a 1Password SSH key.
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))

import run, { type Ports } from "../b2-key"

const { truenas_cloudsync_bucket: bucketName } = parse(
  fs.readFileSync(
    path.join(__dirname, "../../src/deploy/vars/cloudsync.yml"),
    "utf8",
  ),
)
const bucketId = "98599c3ea130c1c8a3110819"

// What a master application key lists, and what Backblaze's key list showed for
// the key that is limited to the bucket.
const adminCapabilities = [
  "bypassGovernance",
  "deleteBuckets",
  "deleteFiles",
  "deleteKeys",
  "listBuckets",
  "listFiles",
  "listKeys",
  "readBuckets",
  "readFiles",
  "shareFiles",
  "writeBuckets",
  "writeFiles",
  "writeKeys",
]
const limitedCapabilities = [
  "deleteFiles",
  "listAllBucketNames",
  "listBuckets",
  "listFiles",
  "readBuckets",
  "readFiles",
  "shareFiles",
  "writeBuckets",
  "writeFiles",
]
const adminId = "00089ce10183189000000000b"
const limitedId = "00089ce10183189000000000c"
const newId = "00089ce101831890000000021"
const secrets = {
  [adminId]: "K000do-not-print-admin",
  [limitedId]: "K000do-not-print-limited",
  [newId]: "K000do-not-print-new",
}

type Stored = {
  secret: string
  capabilities: string[]
  bucket: string | null
}
type Version = {
  fileName: string
  fileId: string
  action: "upload" | "hide"
  content: string
}
type Command = { line: string; input?: string; env?: Record<string, string> }

const world = () => ({
  keys: new Map<string, Stored>([
    [
      adminId,
      {
        secret: secrets[adminId],
        capabilities: adminCapabilities,
        bucket: null,
      },
    ],
    [
      limitedId,
      {
        secret: secrets[limitedId],
        capabilities: limitedCapabilities,
        bucket: bucketName as string,
      },
    ],
  ]),
  versions: [] as Version[],
  nas: { account: limitedId, key: secrets[limitedId] as string },
  // As the truenas item stands: an ID with a secret Backblaze refuses.
  item: {
    fields: [
      { id: "a", label: "username", type: "STRING", value: "admin" },
      { id: "b", label: "b2-key-id", type: "STRING", value: limitedId },
      { id: "c", label: "b2-key", type: "CONCEALED", value: "K000refused" },
      { id: "d", label: "csi-api-key", type: "CONCEALED", value: "csi-1" },
    ],
  },
  commands: [] as Command[],
  // Faults.
  signingRefused: false,
  editFails: false,
  deletesAnyway: false,
  syncHardDeletes: false,
})
type World = ReturnType<typeof world>

const field = (w: World, label: string): string =>
  w.item.fields.find((f) => f.label === label)!.value

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status })
const unauthorized = () =>
  json(401, { status: 401, code: "unauthorized", message: "" })

// Backblaze's v4 API as far as the command uses it, refusing what a key may not.
const fakeFetch =
  (w: World) =>
  async (input: any, init: any): Promise<Response> => {
    const name = new URL(String(input)).pathname.split("/").pop()!
    const auth: string = init.headers.Authorization
    if (name === "b2_authorize_account") {
      const [id, secret] = Buffer.from(auth.slice(6), "base64")
        .toString()
        .split(":")
      const key = w.keys.get(id)
      if (!key || key.secret !== secret) return unauthorized()
      return json(200, {
        accountId: "89ce10183189",
        authorizationToken: `token:${id}`,
        apiInfo: {
          storageApi: {
            apiUrl: "https://api004.backblazeb2.com",
            allowed: {
              buckets: key.bucket ? [{ id: bucketId, name: key.bucket }] : null,
              capabilities: key.capabilities,
              namePrefix: null,
            },
          },
        },
      })
    }
    if (init.headers["Content-Type"] !== "application/json")
      return json(400, {})
    const body = JSON.parse(init.body)
    const key = w.keys.get(auth.slice("token:".length))
    const may = (capability: string) => key?.capabilities.includes(capability)
    switch (name) {
      case "b2_list_buckets":
        return may("listBuckets")
          ? json(200, { buckets: [{ bucketId, bucketName }] })
          : unauthorized()
      case "b2_create_key":
        if (!may("writeKeys")) return unauthorized()
        w.keys.set(newId, {
          secret: secrets[newId],
          capabilities: body.capabilities,
          bucket:
            body.bucketIds.join() === bucketId && !body.namePrefix
              ? bucketName
              : "other",
        })
        return json(200, {
          applicationKeyId: newId,
          applicationKey: secrets[newId],
        })
      case "b2_delete_key":
        if (!may("deleteKeys")) return unauthorized()
        w.keys.delete(body.applicationKeyId)
        return json(200, {})
      case "b2_list_file_versions":
        return may("listFiles")
          ? json(200, {
              files: w.versions.filter((v) =>
                v.fileName.startsWith(body.prefix),
              ),
            })
          : unauthorized()
      case "b2_delete_file_version":
        if (!may("deleteFiles") && !w.deletesAnyway) return unauthorized()
        w.versions = w.versions.filter((v) => v.fileId !== body.fileId)
        return json(200, {})
    }
    return json(404, {})
  }

// rclone's B2 sync: an upload adds a version and a removed file is hidden, unless
// it is told to delete.
const sync = (w: World, folder: string, prefix: string) => {
  const local = fs.readdirSync(folder)
  const newest = (fileName: string) =>
    [...w.versions].reverse().find((v) => v.fileName === fileName)
  const add = (fileName: string, action: "upload" | "hide", content = "") =>
    w.versions.push({
      fileName,
      fileId: `4_z${w.versions.length}`,
      action,
      content,
    })
  for (const name of local) {
    const content = fs.readFileSync(path.join(folder, name), "utf8")
    if (newest(`${prefix}/${name}`)?.content !== content) {
      add(`${prefix}/${name}`, "upload", content)
    }
  }
  for (const fileName of new Set(w.versions.map((v) => v.fileName))) {
    if (local.includes(fileName.slice(prefix.length + 1))) continue
    if (w.syncHardDeletes) {
      w.versions = w.versions.filter((v) => v.fileName !== fileName)
    } else if (newest(fileName)!.action === "upload") {
      add(fileName, "hide")
    }
  }
}

const fakeRun =
  (w: World): Ports["run"] =>
  (command, args, options) => {
    const line = [command, ...args].join(" ")
    w.commands.push({ line, input: options?.input, env: options?.env })
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
    const fail = () => ({ status: 1, stdout: "", stderr: "refused" })
    if (command === "ssh-keygen") return w.signingRefused ? fail() : ok()
    if (command === "ssh") {
      // The command really runs here, against a stand-in midclt.
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-midclt-"))
      try {
        const answer = [
          {
            name: "Backblaze B2",
            provider: { type: "B2", ...w.nas },
          },
        ]
        fs.writeFileSync(
          path.join(bin, "midclt"),
          `#!/bin/sh\ncat <<'END'\n${JSON.stringify(answer)}\nEND\n`,
          { mode: 0o755 },
        )
        const result = spawnSync("sh", ["-c", args[args.length - 1]], {
          env: { PATH: `${bin}:/usr/bin:/bin` },
          encoding: "utf8",
        })
        return {
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        }
      } finally {
        fs.rmSync(bin, { recursive: true, force: true })
      }
    }
    if (command === "rclone") {
      if (args[0] === "version") return ok("rclone v1.70.0")
      const env = options!.env!
      const key = w.keys.get(env.RCLONE_CONFIG_TRIAL_ACCOUNT)
      if (key?.secret !== env.RCLONE_CONFIG_TRIAL_KEY) return fail()
      if (args[0] === "sync") {
        const prefix = args[2].slice(`trial:${bucketName}/`.length)
        sync(w, args[1], prefix)
        return ok()
      }
      const prefix = `${args[1].slice(`trial:${bucketName}/`.length)}/`
      const newest = new Map(
        w.versions
          .filter((v) => v.fileName.startsWith(prefix))
          .map((v) => [v.fileName, v.action]),
      )
      return ok(
        [...newest]
          .filter(([, action]) => action === "upload")
          .map(([name]) => `${name.slice(prefix.length)}\n`)
          .join(""),
      )
    }
    if (line.startsWith("op read --no-newline ")) {
      const ref = args[args.length - 1]
      if (ref === "op://Private/admin/key-id") return ok(adminId)
      if (ref === "op://Private/admin/application-key") {
        return ok(secrets[adminId])
      }
      return fail()
    }
    if (line === "op item get truenas --vault home-ops --format json") {
      return ok(JSON.stringify(w.item))
    }
    if (line === "op item edit truenas --vault home-ops") {
      if (w.editFails) return fail()
      w.item = JSON.parse(options!.input!)
      return ok()
    }
    throw new Error(`unexpected command ${line}`)
  }

const applied: Record<string, string | undefined>[] = []
const command = (w: World, over: Partial<Ports> = {}) =>
  run(
    {
      get: async (name: string) => {
        const values: Record<string, string> = {
          "truenas/ip": "192.0.2.5",
          "truenas/username": "admin",
          "truenas/b2-key-id": field(w, "b2-key-id"),
          "truenas/b2-key": field(w, "b2-key"),
          "andrew-mbp/public-key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        }
        if (!values[name]) throw new Error(`no ${name}`)
        return values[name]
      },
    } as never,
    undefined,
    undefined,
    {
      fetch: fakeFetch(w),
      run: fakeRun(w),
      // tasks/credentials.yml writes these to the NAS.
      playbook: (async (playbook: string) => {
        applied.push({
          playbook: path.basename(playbook),
          id: process.env.TRUENAS_B2_KEY_ID,
          key: process.env.TRUENAS_B2_KEY,
        })
        w.nas = {
          account: process.env.TRUENAS_B2_KEY_ID!,
          key: process.env.TRUENAS_B2_KEY!,
        }
      }) as never,
      ...over,
    },
  )

const env = process.env
beforeEach(() => {
  info.mockClear()
  applied.length = 0
  process.env = {
    ...env,
    OP_VAULT: "home-ops",
    B2_ADMIN_KEY_ID_REF: "op://Private/admin/key-id",
    B2_ADMIN_KEY_REF: "op://Private/admin/application-key",
  }
})
afterAll(() => {
  process.env = env
})

const expectNoSecretShown = (w: World, error = "") => {
  const shown = [
    ...info.mock.calls.map(([line]) => line),
    error,
    ...w.commands.map((c) => c.line),
  ].join("\n")
  for (const secret of Object.values(secrets))
    expect(shown).not.toContain(secret)
}

const failureOf = async (w: World): Promise<string> =>
  command(w).then(
    () => "",
    (error: Error) => error.message,
  )

const expectUnchanged = (w: World) => {
  expect([...w.keys.keys()]).toEqual([adminId, limitedId])
  expect(field(w, "b2-key")).toBe("K000refused")
  expect(applied).toEqual([])
  expect(w.versions).toEqual([])
}

test("moves the NAS to a bucket key that syncs and cannot delete", async () => {
  const w = world()
  await command(w)

  expect(w.keys.get(newId)).toEqual({
    secret: secrets[newId],
    capabilities: ["listBuckets", "listFiles", "readFiles", "writeFiles"],
    bucket: bucketName,
  })
  expect(w.item.fields.map((f) => [f.label, f.value])).toEqual([
    ["username", "admin"],
    ["b2-key-id", newId],
    ["b2-key", secrets[newId]],
    ["csi-api-key", "csi-1"],
  ])
  expect(applied).toEqual([
    { playbook: "b2-credential.yml", id: newId, key: secrets[newId] },
  ])
  expect(info.mock.calls.at(-1)[0]).toContain("uses the key ...0021")
  // The trial's files are gone and no old key was revoked.
  expect(w.versions).toEqual([])
  expect([...w.keys.keys()]).toEqual([adminId, limitedId, newId])
  // The trial's two syncs ran before the NAS was touched, in their own folder.
  const syncs = w.commands.filter((c) => c.line.startsWith("rclone sync "))
  expect(syncs).toHaveLength(2)
  for (const { line } of syncs) {
    expect(line).toMatch(/ trial:smith-simms-family-truenas\/_key-trial-/)
  }
  expectNoSecretShown(w)
})

test("a second run only applies the key 1Password already holds", async () => {
  const w = world()
  await command(w)
  w.commands.length = 0
  applied.length = 0
  delete process.env.B2_ADMIN_KEY_ID_REF
  await command(w)

  expect(applied).toHaveLength(1)
  expect(w.commands.some((c) => /^(rclone sync|op )/.test(c.line))).toBe(false)
})

test.each([
  [
    "the key can delete a stored version",
    { deletesAnyway: true },
    "Deleting a stored version was not refused: 200",
  ],
  [
    "a sync deletes instead of hiding",
    { syncHardDeletes: true },
    "The removed file was not hidden with its version kept",
  ],
  [
    "1Password does not take the key",
    { editFails: true },
    "Saving the key to the truenas item failed: op exited 1.",
  ],
])("when %s, the new key is deleted again", async (_, fault, message) => {
  const w = Object.assign(world(), fault)
  const failure = await failureOf(w)

  expect(failure).toBe(message)
  expectUnchanged(w)
  expectNoSecretShown(w, failure)
})

test("without a key that may create keys nothing changes, and it says how to name one", async () => {
  const w = world()
  delete process.env.B2_ADMIN_KEY_REF

  await expect(command(w)).rejects.toThrow(
    "Set B2_ADMIN_KEY_ID_REF and B2_ADMIN_KEY_REF",
  )
  expectUnchanged(w)
})

test("the signing request goes first, and a refused one starts no ssh", async () => {
  const w = world()
  await command(w)
  const first = w.commands.findIndex((c) => c.line.startsWith("ssh "))
  const signing = w.commands.findIndex((c) => c.line.startsWith("ssh-keygen "))
  expect(signing).toBeGreaterThan(-1)
  expect(signing).toBeLessThan(first)

  const refused = Object.assign(world(), { signingRefused: true })
  applied.length = 0
  await expect(command(refused)).rejects.toThrow("signing request")
  expect(refused.commands.some((c) => c.line.startsWith("ssh "))).toBe(false)
  expectUnchanged(refused)
})

// Rule: the NAS only ever gets a key with exactly listBuckets, listFiles,
// readFiles and writeFiles, on its bucket alone, with no name prefix. Bounded:
// the key 1Password holds with every subset of those four, alone or with one
// other right, on five bucket limits, with and without a prefix.
test("a stored key is applied as it is exactly when it is narrow", async () => {
  delete process.env.B2_ADMIN_KEY_REF
  const needed = ["listBuckets", "listFiles", "readFiles", "writeFiles"]
  const others = adminCapabilities
    .filter((c) => !needed.includes(c))
    .concat("listAllBucketNames", "readBucketLifecycleRules")
  const scopes = [
    null,
    [],
    [bucketName],
    ["another-bucket"],
    [bucketName, "another-bucket"],
  ]
  let cases = 0
  for (let mask = 0; mask < 1 << needed.length; mask++) {
    for (const extra of [undefined, ...others]) {
      for (const scope of scopes) {
        for (const namePrefix of [null, "tm-"]) {
          const capabilities = needed.filter((_, at) => mask & (1 << at))
          if (extra) capabilities.push(extra)
          const w = world()
          w.item.fields[2].value = secrets[limitedId]
          applied.length = 0
          await command(w, {
            fetch: async () =>
              json(200, {
                accountId: "89ce10183189",
                authorizationToken: "token",
                apiInfo: {
                  storageApi: {
                    apiUrl: "https://api004.backblazeb2.com",
                    allowed: {
                      capabilities,
                      buckets:
                        scope && scope.map((name) => ({ id: bucketId, name })),
                      namePrefix,
                    },
                  },
                },
              }),
            // Answered without a shell, which the test above runs.
            run: (name, args, options) =>
              name === "ssh"
                ? { status: 0, stdout: `${w.nas.account}\n`, stderr: "" }
                : fakeRun(w)(name, args, options),
          }).catch(() => {})
          const narrow =
            mask === 15 &&
            !extra &&
            scope?.join() === bucketName &&
            namePrefix === null
          expect([capabilities, scope, namePrefix, applied.length]).toEqual([
            capabilities,
            scope,
            namePrefix,
            narrow ? 1 : 0,
          ])
          cases++
        }
      }
    }
  }
  expect(cases).toBe(16 * (1 + others.length) * 5 * 2)
})

// Rule: whatever single step fails, the NAS only gets a key that 1Password holds
// and that passed the trial, and no created key is left that 1Password does not
// hold. Bounded: each command and each request of a whole switch fails in turn.
test("a failure at any one step leaves no stray key and no unproven one on the NAS", async () => {
  const attempt = async (failAt: number) => {
    const w = world()
    applied.length = 0
    let step = 0
    let refusedDeletion = false
    const backblaze = fakeFetch(w)
    const commands = fakeRun(w)
    const failure = await command(w, {
      fetch: async (input, init) => {
        if (step++ === failAt) return json(500, { code: "internal_error" })
        const response = await backblaze(input, init)
        if (String(input).endsWith("b2_delete_file_version")) {
          refusedDeletion ||= response.status === 401
        }
        return response
      },
      run: (name, args, options) =>
        step++ === failAt
          ? { status: 1, stdout: "", stderr: "" }
          : commands(name, args, options),
    }).then(
      () => undefined,
      (error: Error) => error,
    )
    return { w, failure, steps: step, refusedDeletion }
  }

  const { steps, failure } = await attempt(-1)
  expect(failure).toBeUndefined()
  expect(steps).toBeGreaterThan(15)
  for (let failAt = 0; failAt < steps; failAt++) {
    const { w, failure, refusedDeletion } = await attempt(failAt)
    const held = field(w, "b2-key-id")
    expect([failAt, failure !== undefined]).toEqual([failAt, true])
    expect([failAt, w.keys.has(newId) && held !== newId]).toEqual([
      failAt,
      false,
    ])
    for (const { id, key } of applied) {
      expect([failAt, id, key, refusedDeletion]).toEqual([
        failAt,
        held,
        secrets[newId],
        true,
      ])
    }
  }
})
