// Source: the ask to give the NAS a Backblaze key limited to its bucket with what
// a cloud sync needs and without deleteFiles, to prove hiding and syncing on a
// throwaway prefix before the switch, to keep the key in 1Password and never
// print one; to apply only a key that passed that proof, to every one of the six
// cloud sync tasks' one bucket; to leave no stray key behind a lost answer; and
// the standing direction that a command Andrew runs sends a signing request
// before it uses a 1Password SSH key.
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

import { standInHostKey } from "@ha/ssh-public-keys/test-support/host-keys"

const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))
jest.mock("@ha/ansible", () => ({ runPlaybook: jest.fn() }))

import { needsAnsible } from "../../../../packages/ansible/testing/needs-ansible"
import run, { type Ports } from "../b2-key"

const { truenas_cloudsync_bucket: bucketName, truenas_cloudsync_tasks: tasks } =
  parse(
    fs.readFileSync(
      path.join(__dirname, "../../src/deploy/vars/cloudsync.yml"),
      "utf8",
    ),
  )
// The NAS's id of the credential "Backblaze B2".
const credentialId = 3
const narrowCapabilities = [
  "listBuckets",
  "listFiles",
  "readFiles",
  "writeFiles",
]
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
const secrets: Record<string, string> = {
  [adminId]: "K000do-not-print-admin",
  [limitedId]: "K000do-not-print-limited",
  [newId]: "K000do-not-print-new",
}
// The keys later attempts create.
const madeId = (at: number) => `00089ce1018318900000000${21 + at}`
for (let at = 1; at < 4; at++) {
  secrets[madeId(at)] = `K000do-not-print-new-${at}`
}

type Stored = {
  secret: string
  capabilities: string[]
  bucket: string | null
  name?: string
}
type Version = {
  fileName: string
  fileId: string
  action: "upload" | "hide"
  content: string
  modified: number
}
type Task = [
  description: string,
  path: string,
  credential: number,
  bucket: string,
]
type Command = {
  line: string
  input?: string
  env?: Record<string, string | undefined>
}

const itemId = "3fqkz7yy5jduhbrbt7wzdfbvxa"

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
  stored: 0,
  nas: { account: limitedId, key: secrets[limitedId] as string },
  // As the truenas item stands: an ID with a secret Backblaze refuses.
  item: {
    id: itemId,
    version: 8,
    fields: [
      { id: "a", label: "username", type: "STRING", value: "admin" },
      { id: "b", label: "b2-key-id", type: "STRING", value: limitedId },
      { id: "c", label: "b2-key", type: "CONCEALED", value: "K000refused" },
      { id: "d", label: "csi-api-key", type: "CONCEALED", value: "csi-1" },
      { id: "e", label: "ip", type: "STRING", value: "192.0.2.5" },
      { id: "f", label: "health-dir", type: "STRING", value: "/mnt/health" },
    ],
  },
  commands: [] as Command[],
  tasks: (tasks as { description: string; path: string }[]).map(
    ({ description, path }): Task => [
      description,
      path,
      credentialId,
      bucketName,
    ],
  ),
  backups: [] as Task[],
  apiUrl: "https://api004.backblazeb2.com",
  created: [] as string[],
  proven: new Set<string>(),
  // Faults.
  signingRefused: false,
  editFails: false,
  editSays: "",
  // What op does with the test write that goes before any key.
  testWrite: undefined as "refused" | "ignored" | "failed-after" | undefined,
  deletesAnyway: false,
  syncHardDeletes: false,
  keepsOldTimes: false,
  keepsOldContent: false,
  deletionRefusal: "unauthorized",
})
type World = ReturnType<typeof world>

const field = (w: World, label: string): string | undefined =>
  w.item.fields.find((f) => f.label === label)?.value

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
            apiUrl: w.apiUrl,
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
      case "b2_create_key": {
        if (!may("writeKeys")) return unauthorized()
        const id = madeId(w.created.length)
        w.created.push(id)
        w.keys.set(id, {
          name: body.keyName,
          secret: secrets[id],
          capabilities: body.capabilities,
          bucket:
            body.bucketIds.join() === bucketId && !body.namePrefix
              ? bucketName
              : "other",
        })
        return json(200, {
          applicationKeyId: id,
          applicationKey: secrets[id],
        })
      }
      case "b2_list_keys":
        return may("listKeys")
          ? json(200, {
              keys: [...w.keys].map(([applicationKeyId, k]) => ({
                applicationKeyId,
                keyName: k.name,
              })),
              nextApplicationKeyId: null,
            })
          : unauthorized()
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
        if (!may("deleteFiles") && !w.deletesAnyway) {
          w.proven.add(auth.slice("token:".length))
          return json(401, { status: 401, code: w.deletionRefusal })
        }
        w.versions = w.versions.filter((v) => v.fileId !== body.fileId)
        return json(200, {})
    }
    return json(404, {})
  }

// rclone's B2 sync: an upload adds a version, a new modification time does too,
// and a removed file is hidden, unless it is told to delete.
const newestOf = (w: World, prefix: string) => {
  const newest = new Map<string, Version>()
  for (const v of w.versions) {
    if (v.fileName.startsWith(`${prefix}/`)) newest.set(v.fileName, v)
  }
  return newest
}
const sync = (w: World, folder: string, prefix: string) => {
  const local = fs.readdirSync(folder)
  const add = (
    fileName: string,
    action: "upload" | "hide",
    content = "",
    modified = 0,
  ) =>
    w.versions.push({
      fileName,
      // Unique for good: a removed version's id is never given out again.
      fileId: `4_z${w.stored++}`,
      action,
      content,
      modified,
    })
  for (const name of local) {
    const content = fs.readFileSync(path.join(folder, name), "utf8")
    const modified = Math.floor(fs.statSync(path.join(folder, name)).mtimeMs)
    const old = newestOf(w, prefix).get(`${prefix}/${name}`)
    if (old && w.keepsOldContent && old.content !== content) {
      add(`${prefix}/${name}`, "upload", old.content, modified)
      continue
    }
    if (
      old?.content !== content ||
      (old.modified !== modified && !w.keepsOldTimes)
    ) {
      add(`${prefix}/${name}`, "upload", content, modified)
    }
  }
  for (const [fileName, newest] of newestOf(w, prefix)) {
    if (local.includes(fileName.slice(prefix.length + 1))) continue
    if (w.syncHardDeletes) {
      w.versions = w.versions.filter((v) => v.fileName !== fileName)
    } else if (newest.action === "upload") {
      add(fileName, "hide")
    }
  }
}

// What `midclt call` answers with on TrueNAS 27, as far as the command reads it.
const midcltAnswers = (w: World) => {
  const query = (of: Task[]) =>
    of.map(([description, path, id, bucket]) => ({
      description,
      path,
      credentials: { id, provider: w.nas },
      attributes: { bucket },
    }))
  return {
    "cloudsync.credentials.query": [
      {
        id: credentialId,
        name: "Backblaze B2",
        provider: { type: "B2", ...w.nas },
      },
    ],
    "cloudsync.query": query(w.tasks),
    "cloud_backup.query": query(w.backups),
  }
}
const midclt = (w: World) =>
  `#!/bin/sh\ncase "$2" in\n${Object.entries(midcltAnswers(w))
    .map(
      ([method, answer]) =>
        `${method}) cat <<'END'\n${JSON.stringify(answer)}\nEND\n;;`,
    )
    .join("\n")}\nesac\n`
// The same answer for the bounded runs, which start no shell.
const state = (w: World) =>
  JSON.stringify({
    keyId: w.nas.account,
    credential: credentialId,
    syncs: w.tasks,
    backups: w.backups,
  })

// Really runs the command that edits the item, against a stand-in `op` that
// takes its input as op 2.34.0 does: from a pipe, and from nothing else. A
// direct spawn hands it a socket, and the item stays as it was.
const editItem = (command: string, args: string[], input: string): string => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-op-"))
  const written = path.join(bin, "written")
  try {
    fs.writeFileSync(
      path.join(bin, "op"),
      `#!${process.execPath}\nconst fs = require("node:fs")\nif (process.argv.slice(2).join(" ") !== "item edit ${itemId} --vault home-ops") process.exit(2)\nif (fs.fstatSync(0).isFIFO()) fs.writeFileSync(${JSON.stringify(written)}, fs.readFileSync(0))\n`,
      { mode: 0o755 },
    )
    const result = spawnSync(command, args, {
      input,
      env: { PATH: `${bin}:/usr/bin:/bin` },
      encoding: "utf8",
    })
    expect(result.status).toBe(0)
    return fs.existsSync(written) ? fs.readFileSync(written, "utf8") : ""
  } finally {
    fs.rmSync(bin, { recursive: true, force: true })
  }
}

const fakeRun =
  (w: World, shell = true): Ports["run"] =>
  (command, args, options) => {
    const line = [command, ...args].join(" ")
    w.commands.push({ line, input: options?.input, env: options?.env })
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
    const fail = () => ({ status: 1, stdout: "", stderr: "refused" })
    if (command === "ssh-keygen") return w.signingRefused ? fail() : ok()
    if (command === "ssh") {
      if (!shell) return ok(state(w))
      // The command really runs here, against a stand-in midclt.
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-midclt-"))
      try {
        fs.writeFileSync(path.join(bin, "midclt"), midclt(w), { mode: 0o755 })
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
      const key = w.keys.get(env.RCLONE_CONFIG_TRIAL_ACCOUNT!)
      if (key?.secret !== env.RCLONE_CONFIG_TRIAL_KEY) return fail()
      if (args[0] === "sync") {
        const prefix = args[2].slice(`trial:${bucketName}/`.length)
        sync(w, args[1], prefix)
        return ok()
      }
      const [prefix, name] = args[1]
        .slice(`trial:${bucketName}/`.length)
        .split("/")
      const newest = newestOf(w, prefix)
      if (args[0] === "cat") {
        return ok(newest.get(`${prefix}/${name}`)!.content)
      }
      return ok(
        JSON.stringify(
          [...newest.values()]
            .filter((v) => v.action === "upload")
            .map((v) => ({
              Path: v.fileName.slice(prefix.length + 1),
              ModTime: new Date(v.modified).toISOString(),
            })),
        ),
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
    if (
      line ===
      "op item get truenas --vault home-ops --format json --cache=false"
    ) {
      return ok(JSON.stringify(w.item))
    }
    if (line.includes("op item edit")) {
      // The test write comes while the item does not yet name a new key.
      const saving = isSave(options!.input!)
      if (!saving && w.testWrite === "refused") {
        return { ...fail(), stderr: w.editSays }
      }
      if (!saving && w.testWrite === "ignored") return ok()
      if (saving && w.editFails) return { ...fail(), stderr: w.editSays }
      // Without a shell, as in the order matrix, the write stays in memory: the
      // tests with one show that it reaches op.
      const written = shell
        ? editItem(command, args, options!.input!)
        : options!.input!
      // 1Password numbers each save.
      if (written) {
        w.item = { ...JSON.parse(written), version: w.item.version + 1 }
      }
      return !saving && w.testWrite === "failed-after" ? fail() : ok()
    }
    throw new Error(`unexpected command ${line}`)
  }

const isEdit = (args: string[]): boolean =>
  args.some((arg) => arg.includes("op item edit"))

// The write of a key, as against the test write before it.
const isSave = (input: string): boolean =>
  Object.values(secrets).some((secret) => input.includes(secret))

/** A person reads the item again and names the version they saw. */
const inspect = (w: World) => {
  process.env.B2_ITEM_VERSION = String(w.item.version)
}

const applied: Record<string, string | undefined>[] = []
const command = (w: World, over: Partial<Ports> = {}) =>
  run(
    {
      get: async (name: string) => {
        if (name === "truenas/ssh-host-key") return standInHostKey("truenas")
        if (name !== "andrew-mbp/public-key") throw new Error(`no ${name}`)
        return "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA"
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
    B2_ITEM_ID: itemId,
    B2_ITEM_VERSION: "8",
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

const failureOf = async (
  w: World,
  over: Partial<Ports> = {},
): Promise<string> =>
  command(w, over).then(
    () => "",
    (error: Error) => error.message,
  )

const expectUnchanged = (w: World) => {
  expect([...w.keys.keys()]).toEqual([adminId, limitedId])
  expect(field(w, "b2-key")).toBe("K000refused")
  expect(field(w, "b2-key-trial-id")).toBeUndefined()
  expect(applied).toEqual([])
  expect(w.versions).toEqual([])
}

test("moves the NAS to a bucket key that syncs and cannot delete", async () => {
  const w = world()
  await command(w)

  expect(w.keys.get(newId)).toEqual({
    name: expect.stringMatching(
      /^smith-simms-family-truenas-sync-[0-9a-f]{8}$/,
    ),
    secret: secrets[newId],
    capabilities: narrowCapabilities,
    bucket: bucketName,
  })
  expect(w.item.fields.map((f) => [f.label, f.value])).toEqual([
    ["username", "admin"],
    ["b2-key-id", newId],
    ["b2-key", secrets[newId]],
    ["csi-api-key", "csi-1"],
    ["ip", "192.0.2.5"],
    ["health-dir", "/mnt/health"],
    ["b2-key-new-name", w.keys.get(newId)!.name],
    ["b2-key-trial-id", newId],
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
  inspect(w)
  await command(w)

  expect(applied).toHaveLength(1)
  expect(w.created).toEqual([newId])
  expect(w.commands.some((c) => /^rclone sync|op item edit/.test(c.line))).toBe(
    false,
  )
})

/** 1Password holds a narrow key that no trial of this command has seen. */
const withUntriedKey = () => {
  const w = world()
  w.keys.get(limitedId)!.capabilities = narrowCapabilities
  w.item.fields[2].value = secrets[limitedId]
  return w
}

test("a narrow key that has not passed the trial is tried before the NAS gets it", async () => {
  const w = withUntriedKey()
  await command(w)

  expect(w.proven).toEqual(new Set([limitedId]))
  expect(field(w, "b2-key-trial-id")).toBe(limitedId)
  expect(applied).toHaveLength(1)
  expect(w.created).toEqual([])

  const failing = Object.assign(withUntriedKey(), { deletesAnyway: true })
  applied.length = 0
  await expect(command(failing)).rejects.toThrow("was not refused")
  expect(applied).toEqual([])
  expect(field(failing, "b2-key-trial-id")).toBeUndefined()
  expect([...failing.keys.keys()]).toEqual([adminId, limitedId])
})

test.each([
  [
    "the key can delete a stored version",
    { deletesAnyway: true },
    "Deleting a stored version was not refused for the key's rights: HTTP 200.",
  ],
  [
    "the deletion is refused for the sign-in and not for the key's rights",
    { deletionRefusal: "expired_auth_token" },
    "Deleting a stored version was not refused for the key's rights: HTTP 401.",
  ],
  [
    "a sync deletes instead of hiding",
    { syncHardDeletes: true },
    "The removed file was not hidden with its version kept",
  ],
  [
    "a sync leaves the old modification time",
    { keepsOldTimes: true },
    "The sync did not store the new modification time",
  ],
  [
    "a sync leaves the old content",
    { keepsOldContent: true },
    "The folder does not hold what the files hold",
  ],
])("when %s, the new key is deleted again", async (_, fault, message) => {
  const w = Object.assign(world(), fault)
  const failure = await failureOf(w)

  expect(failure).toBe(message)
  expectUnchanged(w)
  expectNoSecretShown(w, failure)
})

test("when 1Password does not take the key, the key stays and is named", async () => {
  const w = Object.assign(world(), { editFails: true })
  const failure = await failureOf(w)

  expect(failure).toContain("the write of the key ...0021, named")
  expect(failure).toContain("Keep that key on Backblaze")
  expect(failure).toContain("until the write has been reconciled")
  expect([...w.keys.keys()]).toEqual([adminId, limitedId, newId])
  expect(field(w, "b2-key")).toBe("K000refused")
  expect(applied).toEqual([])
  expectNoSecretShown(w, failure)
})

// Source: the first mate's ask, after a run made a key that 1Password never
// got: a write that is refused, or that op leaves out, must cost no key.
test.each([
  ["refuses the test write", "refused", "(op exited 1)"],
  ["writes nothing and reports success", "ignored", "(op exited 0)"],
  ["writes and reports a failure", "failed-after", "(op exited 1)"],
] as const)("when op %s, no key is created", async (_, testWrite, status) => {
  const w = Object.assign(world(), {
    testWrite,
    editSays: "[ERROR] You do not have permission\n",
  })
  const asked: string[] = []
  const backblaze = fakeFetch(w)
  const failure = await failureOf(w, {
    fetch: async (input, init) => {
      asked.push(String(input))
      return backblaze(input, init)
    },
  })

  expect(failure).toContain("No key was created and the NAS is unchanged")
  expect(failure).toContain(status)
  if (testWrite === "refused") {
    expect(failure).toContain("op's reason: the edit is not permitted.")
  }
  expect(asked.filter((url) => url.endsWith("b2_create_key"))).toEqual([])
  expectUnchanged(w)
  expectNoSecretShown(w, failure)
})

// Source: the ask never to print a key. op's words can hold one escaped or in
// part, so none of them is repeated.
test("what op says about a refused write is never repeated", async () => {
  const fragment = secrets[newId].slice(0, 12)
  const w = Object.assign(world(), {
    editFails: true,
    editSays: `[ERROR] invalid JSON near "${fragment}\\u0022 K000refused"\n`,
  })
  const failure = await failureOf(w)

  expect(failure).toContain("op gave another reason, which is not shown")
  expect(failure).not.toContain(fragment)
  expect(failure).not.toContain("K000refused")
  expectNoSecretShown(w, failure)
})

// Source: the run that stopped with "Backblaze could not be reached
// (UND_ERR_SOCKET)". rclone and op block the process, so Node does not see
// Backblaze close a connection it keeps. The server is a process of its own, to
// close it meanwhile.
test("a connection Backblaze closes while a program runs does not stop the switch", async () => {
  const server = spawn(process.execPath, [
    "-e",
    `const server = require("node:http").createServer((request, response) => {
      request.resume().on("end", () =>
        response.end("{}", () => setTimeout(() => request.socket.end(), 50)),
      )
    })
    // Not console.log, which colors a number under nx's FORCE_COLOR.
    server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port)))`,
    // Names the run's temporary folder, so that the next run stops a server a
    // killed one leaves (packages/test-leftovers).
    path.join(os.tmpdir(), "backblaze-stand-in"),
  ])
  try {
    const port = await new Promise<string>((resolve) =>
      server.stdout.once("data", (line) => resolve(String(line).trim())),
    )
    const w = world()
    const backblaze = fakeFetch(w)
    const commands = fakeRun(w)
    // Only a program that follows a request can leave a closed connection
    // behind. Blocking before every one would outlast the test's time limit.
    let answered = false
    await command(w, {
      // Each request really crosses a connection, with the command's own
      // options, before the stand-in Backblaze answers it.
      fetch: async (input, init) => {
        await (await fetch(`http://127.0.0.1:${port}`, init)).text()
        answered = true
        return backblaze(input, init)
      },
      run: (name, args, options) => {
        if (answered) spawnSync("sleep", ["0.2"])
        answered = false
        return commands(name, args, options)
      },
    })

    expect(applied).toHaveLength(1)
  } finally {
    server.kill()
  }
})

test("an item read back without its fields deletes no key", async () => {
  const w = world()
  const commands = fakeRun(w)
  let edited = false
  const failure = await failureOf(w, {
    run: (name, args, options) => {
      const result = commands(name, args, options)
      if (isEdit(args) && isSave(options!.input!)) edited = true
      else if (name === "op" && edited) return { ...result, stdout: "{}" }
      return result
    },
  })

  expect(failure).toContain("Keep that key on Backblaze")
  expect(w.keys.has(newId)).toBe(true)
  expect(field(w, "b2-key-id")).toBe(newId)
})

test("a create answered without the key is found by its name and deleted", async () => {
  const w = world()
  const backblaze = fakeFetch(w)
  const failure = await failureOf(w, {
    fetch: async (input, init) => {
      const response = await backblaze(input, init)
      return String(input).endsWith("b2_create_key") ? json(200, {}) : response
    },
  })

  expect(failure).toContain("...0021 was made all the same and is deleted")
  expect(failure).toContain("The NAS is unchanged.")
  expectUnchanged(w)
})

// Source: HOO-1328, a run cut off after the save says only what it knows, and
// does not write the NAS again.
const said = `The last 1Password check showed this key, ...0021. This run cannot confirm that the NAS uses it. Keep every key and do not run the switch again.`
test.each([
  [
    "a connection lost during the write",
    said,
    (w: World): Partial<Ports> => ({
      playbook: async () => {
        applied.push({ id: process.env.TRUENAS_B2_KEY_ID })
        // 1Password can change under the run after its last check.
        w.item.fields.find((f) => f.label === "b2-key-id")!.value = madeId(1)
        throw new Error("ansible-playbook printed K000do-not-print-new")
      },
    }),
  ],
  [
    "a connection lost during the read after the write",
    said,
    (w: World): Partial<Ports> => {
      const commands = fakeRun(w)
      return {
        run: (name, args, options) =>
          name === "ssh" && applied.length > 0
            ? { status: 255, stdout: "", stderr: "" }
            : commands(name, args, options),
      }
    },
  ],
  [
    "a NAS that reports another key",
    `The NAS did not report the expected key. ${said}`,
    (w: World): Partial<Ports> => ({
      playbook: async () => {
        applied.push({ id: process.env.TRUENAS_B2_KEY_ID })
      },
    }),
  ],
])("%s is reported as unconfirmed", async (_, message, lost) => {
  const w = world()
  const failure = await failureOf(w, lost(w))

  expect(failure).toBe(message)
  expect(applied).toHaveLength(1)
  expect(w.keys.has(newId)).toBe(true)
})

// Source: HOO-1328, a Backblaze call that only reads is asked once more when no
// answer comes, and nothing that changes something is ever sent twice.
const losing = (w: World, name: string, times: number) => {
  const backblaze = fakeFetch(w)
  const sent: string[] = []
  const fetch: Ports["fetch"] = async (input, init) => {
    const url = String(input)
    // Who asks is part of the request: the cleanup deletes the version the trial
    // was refused, with another key.
    const { Authorization } = init?.headers as Record<string, string>
    sent.push(`${url} ${Authorization} ${init?.body ?? ""}`)
    if (url.endsWith(name) && times-- > 0) throw new TypeError("fetch failed")
    return backblaze(input, init)
  }
  return { sent, fetch }
}

test.each(["b2_authorize_account", "b2_list_buckets", "b2_list_file_versions"])(
  "%s is asked once more when it gets no answer",
  async (name) => {
    const w = world()
    await command(w, { fetch: losing(w, name, 1).fetch })

    expect(applied).toHaveLength(1)
  },
)

test("a read that gets no answer twice stops the run", async () => {
  const w = world()
  const { sent, fetch } = losing(w, "b2_list_buckets", 2)

  expect(await failureOf(w, { fetch })).toContain("could not be reached")
  expect(sent.filter((s) => s.includes("b2_list_buckets"))).toHaveLength(2)
  expectUnchanged(w)
})

test("the list of keys is asked once more after a create with no answer", async () => {
  const w = world()
  const lists = losing(w, "b2_list_keys", 1)
  const failure = await failureOf(w, {
    fetch: async (input, init) => {
      const response = await lists.fetch(input, init)
      if (String(input).endsWith("b2_create_key")) {
        throw new TypeError("fetch failed")
      }
      return response
    },
  })

  expect(failure).toContain("...0021 was made all the same and is deleted")
  expectUnchanged(w)
})

test.each(["b2_create_key", "b2_delete_file_version", "b2_delete_key"])(
  "%s is not sent again when it gets no answer",
  async (name) => {
    const w = world()
    const { sent, fetch } = losing(w, name, 1)
    // A key is deleted only after a failed step.
    const commands = fakeRun(w)
    await failureOf(w, {
      fetch,
      run: (program, args, options) =>
        program === "rclone" && args[0] === "sync" && name === "b2_delete_key"
          ? { status: 1, stdout: "", stderr: "" }
          : commands(program, args, options),
    })

    const calls = sent.filter((s) => s.includes(name))
    expect(calls.length).toBeGreaterThan(0)
    expect(new Set(calls).size).toBe(calls.length)
  },
)

test("the name of the key is shown before Backblaze is asked to make it", async () => {
  const w = world()
  const backblaze = fakeFetch(w)
  let shown: unknown
  info.mockClear()
  await command(w, {
    fetch: async (input, init) => {
      if (String(input).endsWith("b2_create_key")) {
        const { keyName } = JSON.parse(String(init?.body))
        shown = info.mock.calls.some(([line]) => line.includes(keyName))
      }
      return backblaze(input, init)
    },
  })

  expect(shown).toBe(true)
})

// Source: the review's ask that an interrupted write can be told apart. A run
// stopped inside a write has to have said which one.
test.each([
  ["a new key", world],
  ["a stored key with no trial record", withUntriedKey],
])(
  "every write to the item is named before it starts, for %s",
  async (_, made) => {
    const w = made()
    const commands = fakeRun(w)
    const said: { input: string; line: string }[] = []
    info.mockClear()
    await command(w, {
      run: (name, args, options) => {
        if (isEdit(args)) {
          said.push({
            input: options!.input!,
            line: String(info.mock.calls.at(-1)?.[0]),
          })
        }
        return commands(name, args, options)
      },
    })

    expect(said.length).toBeGreaterThan(0)
    for (const { input, line } of said) {
      expect(line).toMatch(/^Writing the /)
      const sent = JSON.parse(input).fields
      const value = (label: string) =>
        sent.find((f: any) => f.label === label)?.value
      expect(line).toContain(
        isSave(input) ? value("b2-key-id").slice(-4) : value("b2-key-new-name"),
      )
    }
  },
)

// The same order for the test write, which holds the item as it was before there
// was a key: it lands last and puts the old key ID back, so that run is held too.
test("a late test write that lands after a second run deletes no key", async () => {
  const w = world()
  const before = field(w, "b2-key-id")
  const commands = fakeRun(w)
  let land: () => unknown = () => {}
  let name = ""
  const failure = await failureOf(w, {
    run: (program, args, options) => {
      if (!isEdit(args)) return commands(program, args, options)
      name = JSON.parse(options!.input!).fields.find(
        (f: any) => f.label === "b2-key-new-name",
      ).value
      land = () => commands(program, args, options)
      return { status: 1, stdout: "", stderr: "" }
    },
  })
  expect(failure).toContain(`the test write of the name ${name}`)
  expect(failure).toContain("Do not run this again until this has been")

  await command(w)
  expect(field(w, "b2-key-id")).toBe(w.nas.account)
  land()

  expect(field(w, "b2-key-id")).toBe(before)
  expect(w.keys.has(w.nas.account)).toBe(true)
})

// The order the spec of the switch finds when a person runs it again while the
// first run's write is still on its way: a second key is made, and the first one
// lands in 1Password afterwards. Neither key is deleted.
test("a late write that lands after a second run leaves both keys working", async () => {
  const w = world()
  const commands = fakeRun(w)
  let land: () => unknown = () => {}
  const failure = await failureOf(w, {
    run: (name, args, options) => {
      if (!isEdit(args) || !isSave(options!.input!)) {
        return commands(name, args, options)
      }
      land = () => commands(name, args, options)
      return { status: 1, stdout: "", stderr: "" }
    },
  })
  expect(failure).toContain("until the write has been reconciled")

  inspect(w)
  await command(w)
  land()

  expect(field(w, "b2-key-id")).toBe(newId)
  expect(w.nas.account).toBe(madeId(1))
  for (const id of [newId, madeId(1)]) {
    expect(w.keys.has(id)).toBe(true)
    expect(w.proven.has(id)).toBe(true)
  }
})

// Source: the review's ask that the switch write only the item that was
// inspected, at its inspected version or the one its own test write made.
test.each([
  [
    "another item answers to the name",
    (w: World) => (w.item.id = "another"),
    "it is not the item inspected",
  ],
  [
    "the item was saved since it was inspected",
    (w: World) => (w.item.version = 9),
    "it is at version 9, not 8",
  ],
  [
    "no inspected version is given",
    () => delete process.env.B2_ITEM_VERSION,
    "set B2_ITEM_ID and B2_ITEM_VERSION",
  ],
  [
    "ip is missing, username twice and health-dir blank",
    (w: World) => {
      w.item.fields = w.item.fields.filter((f) => f.label !== "ip")
      w.item.fields.push({ ...w.item.fields[0] })
      w.item.fields.find((f) => f.label === "health-dir")!.value = " "
    },
    "ip is missing, username is there more than once, health-dir is blank.",
  ],
])("when %s, nothing is written and no key made", async (_, arrange, said) => {
  const w = world()
  arrange(w)
  const failure = await failureOf(w)

  expect(failure).toContain("The truenas item was refused")
  expect(failure).toContain(said)
  expect(w.commands.some((c) => c.line.includes("op item edit"))).toBe(false)
  expectUnchanged(w)
  expectNoSecretShown(w, failure)
})

test("an edit between the test write and the save is refused", async () => {
  const w = world()
  const backblaze = fakeFetch(w)
  const failure = await failureOf(w, {
    fetch: async (input, init) => {
      if (String(input).endsWith("b2_create_key")) {
        w.item.fields[0].value = "someone-else"
        w.item.version++
      }
      return backblaze(input, init)
    },
  })

  expect(failure).toContain("it is at version 10, not 9")
  expect(
    w.commands.filter((c) => c.line.includes("op item edit")),
  ).toHaveLength(1)
  expect(field(w, "username")).toBe("someone-else")
  expectUnchanged(w)
  expectNoSecretShown(w, failure)
})

/** 1Password holds a narrow key that already passed the trial. */
const withProvenKey = () => {
  const w = withUntriedKey()
  w.item.fields.push({
    id: "g",
    label: "b2-key-trial-id",
    type: "STRING",
    value: limitedId,
  })
  return w
}

// Source: the review's ask that an earlier save landing between the run's check
// of the item and the write to the NAS changes nothing there, on each of the
// three ways to it. The save lands while the NAS is read, or after this run's
// own last write.
test.each([
  ["a new key", world, 2],
  ["a stored key with no trial record", withUntriedKey, 1],
  ["a stored key that passed before", withProvenKey, 0],
])(
  "an earlier save landing before the NAS write is refused, for %s",
  async (_, made, edits) => {
    const w = made()
    const commands = fakeRun(w)
    let written = 0
    let landed = false
    const land = () => {
      if (landed) return
      landed = true
      w.item.fields.find((f) => f.label === "b2-key-id")!.value = madeId(1)
      w.item.version++
    }
    const failure = await failureOf(w, {
      run: (name, args, options) => {
        if (!edits && name === "ssh") land()
        const result = commands(name, args, options)
        if (isEdit(args)) written++
        // The answer to the read that confirms the last write is already made.
        else if (edits && written === edits && args[0] === "item") land()
        return result
      },
    })

    expect(landed).toBe(true)
    expect(applied).toEqual([])
    expect(failure).toContain("The NAS was not changed")
    expectNoSecretShown(w, failure)
  },
)

// Source: the review's ask that a field the switch keeps is compared by which
// field it is and all it holds, not by label and value alone.
test.each([
  ["changes a field's type", (f: any[]) => (f[3].type = "STRING")],
  ["moves a field to a section", (f: any[]) => (f[3].section = { id: "s" })],
  [
    "keeps one of two like fields twice",
    (f: any[]) => (f[f.findIndex((x) => x.id === "d2")] = { ...f[3] }),
  ],
])("a write that %s is not confirmed", async (_, alter) => {
  const w = world()
  w.item.fields.push({ ...w.item.fields[3], id: "d2" })
  const commands = fakeRun(w)
  const failure = await failureOf(w, {
    run: (name, args, options) => {
      const result = commands(name, args, options)
      if (isEdit(args)) alter(w.item.fields)
      return result
    },
  })

  expect(failure).toContain("did not confirm the test write")
  expect(w.created).toEqual([])
})

// A save beside this run's own leaves the item two versions on.
test("a write that does not read back one version on is not confirmed", async () => {
  const w = world()
  const commands = fakeRun(w)
  const failure = await failureOf(w, {
    run: (name, args, options) => {
      const result = commands(name, args, options)
      if (isEdit(args)) w.item.version++
      return result
    },
  })

  expect(failure).toContain("did not confirm the test write")
  expectUnchanged(w)
})

test("a NAS field that holds something other than a key ID is not printed", async () => {
  const w = world()
  w.nas.account = secrets[adminId]
  await command(w)

  expect(info.mock.calls.flat().join()).toContain("uses the key (not a key ID)")
  expectNoSecretShown(w)
})

test("without a key that may create keys nothing changes, and it says how to name one", async () => {
  const w = world()
  delete process.env.B2_ADMIN_KEY_REF

  await expect(command(w)).rejects.toThrow(
    "Set B2_ADMIN_KEY_ID_REF and B2_ADMIN_KEY_REF",
  )
  expectUnchanged(w)
})

test("a value where a 1Password reference belongs reaches no command line", async () => {
  const w = world()
  process.env.B2_ADMIN_KEY_REF = secrets[adminId]
  const failure = await failureOf(w)

  expect(failure).toContain("never to the values")
  expect(w.commands.some((c) => c.line.startsWith("op read"))).toBe(false)
  expectUnchanged(w)
  expectNoSecretShown(w, failure)
})

test("rclone takes no setting from the shell it runs in", async () => {
  process.env.RCLONE_B2_ENDPOINT = "https://elsewhere.example"
  process.env.RCLONE_DUMP = "headers,auth"
  const w = world()
  await command(w)

  const rclone = w.commands.filter((c) => c.env?.RCLONE_CONFIG_TRIAL_KEY)
  expect(rclone.length).toBeGreaterThan(2)
  for (const { env } of rclone) {
    const set = Object.entries({ ...process.env, ...env })
      .filter(([name, value]) => name.startsWith("RCLONE_") && value)
      .map(([name]) => name)
      .sort()
    expect(set).toEqual([
      "RCLONE_CONFIG",
      "RCLONE_CONFIG_TRIAL_ACCOUNT",
      "RCLONE_CONFIG_TRIAL_KEY",
      "RCLONE_CONFIG_TRIAL_TYPE",
    ])
  }
})

test("a sign-in that names another address gets no token sent there", async () => {
  const w = Object.assign(world(), { apiUrl: "https://elsewhere.example" })
  const asked: string[] = []
  const backblaze = fakeFetch(w)
  await expect(
    command(w, {
      fetch: async (input, init) => {
        asked.push(new URL(String(input)).host)
        return backblaze(input, init)
      },
    }),
  ).rejects.toThrow("not its own")
  expect(new Set(asked)).toEqual(new Set(["api.backblazeb2.com"]))
})

test.each([
  [
    "truenas/b2-bucket names another bucket",
    (w: World) =>
      w.item.fields.push({
        id: "g",
        label: "b2-bucket",
        type: "STRING",
        value: "another-bucket",
      }),
    "names another bucket than",
  ],
  [
    "a task on the NAS uploads to another bucket",
    (w: World) => (w.tasks[0][3] = "another-bucket"),
    "for another bucket",
  ],
  [
    "the license database's task is not on the credential",
    (w: World) => (w.tasks[w.tasks.length - 1][2] = 4),
    '"Backblaze B2 - /mnt/tank/backups/license-db" is not one cloud sync task',
  ],
  [
    "only a cloud backup of the same name uses the credential",
    (w: World) => w.backups.push(w.tasks.pop()!),
    '"Backblaze B2 - /mnt/tank/backups/license-db" is not one cloud sync task',
  ],
])("when %s, nothing changes", async (_, arrange, message) => {
  const w = world()
  arrange(w)
  await expect(command(w)).rejects.toThrow(message)
  expectUnchanged(w)
})

test("the signing request goes first, and a refused one starts no ssh", async () => {
  const w = world()
  await command(w)
  const first = w.commands.findIndex((c) => c.line.startsWith("ssh "))
  const signing = w.commands.findIndex((c) => c.line.startsWith("ssh-keygen "))
  expect(signing).toBeGreaterThan(-1)
  expect(signing).toBeLessThan(first)
  // A read trusts the saved host key alone, not what the account's files name.
  expect(w.commands[first].line).toContain("UserKnownHostsFile=")
  expect(w.commands[first].line).toContain("GlobalKnownHostsFile=/dev/null")

  const refused = Object.assign(world(), { signingRefused: true })
  applied.length = 0
  await expect(command(refused)).rejects.toThrow("signing request")
  expect(refused.commands.some((c) => c.line.startsWith("ssh "))).toBe(false)
  expectUnchanged(refused)
})

// The real playbook through the real runPlaybook, with an ssh that records its
// arguments and runs the module here, against a stand-in midclt.
needsAnsible(test)(
  "the write checks the NAS's host key and logs in with the signed-for key",
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-play-"))
    try {
      const program = (name: string, script: string) =>
        fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}`, {
          mode: 0o755,
        })
      program(
        "ssh",
        `echo "$*" >> '${dir}/ssh.log'
for last; do :; done
exec sh -c "$last"
`,
      )
      program(
        "midclt",
        `case "$2" in
  cloudsync.credentials.query) echo '[{"id": 3, "name": "Backblaze B2", "provider": {"type": "B2", "account": "old", "key": "old"}}]' ;;
  *) echo "$*" >> '${dir}/writes.log'; cat >> '${dir}/payload' ;;
esac
`,
      )
      process.env = {
        ...process.env,
        PATH: `${dir}:${env.PATH}`,
        // As runPlaybook sets it.
        ANSIBLE_HOST_KEY_CHECKING: "False",
        ANSIBLE_HOME: path.join(dir, "ansible"),
        ANSIBLE_REMOTE_TMP: path.join(dir, "remote"),
        ANSIBLE_SSH_TRANSFER_METHOD: "piped",
      }
      const w = world()
      const { runPlaybook } = jest.requireActual("@ha/ansible")
      await command(w, {
        playbook: async (...args: Parameters<Ports["playbook"]>) => {
          await runPlaybook(...args)
          w.nas.account = newId
        },
      })

      const lines = fs
        .readFileSync(path.join(dir, "ssh.log"), "utf8")
        .trim()
        .split("\n")
      // runPlaybook first asks for the host key, offering no credential.
      const signIns = lines.filter(
        (line) => !line.includes("PreferredAuthentications=none"),
      )
      expect(signIns.length).toBeGreaterThan(0)
      for (const line of signIns) {
        expect(line).toContain("UserKnownHostsFile=")
        expect(line).toContain("StrictHostKeyChecking=yes")
        expect(line).not.toContain("StrictHostKeyChecking=no")
        expect(line).toContain("-F none")
        expect(line).toContain("IdentitiesOnly=yes")
        expect(line).toMatch(/IdentityFile="[^"]*login\.pub"/)
        expect(line).not.toContain(secrets[newId])
        // No connection outlives its call, so none goes stale while another
        // program runs.
        expect(line).not.toMatch(/Control(Master|Persist)/)
      }
      expect(fs.readFileSync(path.join(dir, "writes.log"), "utf8")).toBe(
        "call cloudsync.credentials.update 3 -\n",
      )
      expect(fs.readFileSync(path.join(dir, "payload"), "utf8")).toContain(
        secrets[newId],
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000,
)

// Rule: the NAS only gets a key that has passed the trial as it is exactly when
// it has exactly listBuckets, listFiles, readFiles and writeFiles, on its bucket
// alone, with no name prefix. Bounded: the key 1Password holds with every subset
// of those four, alone or with one other right, on five bucket limits, with and
// without a prefix.
test("a stored key is applied as it is exactly when it is narrow", async () => {
  delete process.env.B2_ADMIN_KEY_REF
  const needed = narrowCapabilities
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
          w.item.fields.push({
            id: "g",
            label: "b2-key-trial-id",
            type: "STRING",
            value: limitedId,
          })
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
            run: fakeRun(w, false),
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
  // Every case that reads the NAS writes its host key pin to disk.
}, 60_000)

// Rule, from the spec of the switch (refused, reply lost and late requests, up to
// three runs): the NAS only gets a key that passed the trial; a key 1Password
// holds is never deleted; every other key made and every trial folder left is
// named in an error; and a run that starts once late requests have landed and
// the item was inspected again finishes, making no key where 1Password holds a proven one. Bounded here: each
// command, request and playbook run of a whole switch, alone and in pairs,
// refused or with the reply lost, and creating the key and saving it also done
// only after the run ended.
type Kind = "refused" | "lost" | "late"
type Fault = { at: number; kind: Kind }

const attempt = async (w: World, faults: Fault[]) => {
  let step = 0
  const next = () => {
    const at = step++
    return faults.find((f) => f.at === at)?.kind
  }
  // Only these two writes can make 1Password or Backblaze hold something new.
  const canBeLate: number[] = []
  const late: (() => unknown)[] = []
  const backblaze = fakeFetch(w)
  const commands = fakeRun(w, false)
  const playbook = async () => {
    const fault = next()
    if (!fault || fault === "lost") {
      w.nas = {
        account: process.env.TRUENAS_B2_KEY_ID!,
        key: process.env.TRUENAS_B2_KEY!,
      }
    }
    if (fault) throw new Error("ansible-playbook ended with status 4")
  }
  const failure = await failureOf(w, {
    fetch: async (input, init) => {
      if (String(input).endsWith("b2_create_key")) canBeLate.push(step)
      const fault = next()
      if (fault === "refused") return json(500, { code: "internal_error" })
      if (fault === "late") late.push(() => backblaze(input, init))
      else {
        const response = await backblaze(input, init)
        if (!fault) return response
      }
      throw new TypeError("fetch failed")
    },
    run: (name, args, options) => {
      if (isEdit(args)) canBeLate.push(step)
      const fault = next()
      const failed = { status: 1, stdout: "", stderr: "" }
      if (fault === "refused") return failed
      if (fault === "late") {
        late.push(() => commands(name, args, options))
        return failed
      }
      const result = commands(name, args, options)
      return fault ? failed : result
    },
    playbook: playbook as never,
  })
  for (const land of late) await land()
  return { failure, steps: step, canBeLate }
}

const broken = (w: World, failure: string): string[] => {
  const held = field(w, "b2-key-id")!
  const problems: string[] = []
  if (w.nas.account !== limitedId) {
    if (w.nas.account !== held) problems.push("NAS key not in 1Password")
    if (!w.proven.has(w.nas.account)) problems.push("NAS key not proven")
  }
  if (w.created.includes(held) && !w.keys.has(held)) {
    problems.push("the key 1Password holds was deleted")
  }
  for (const id of w.created) {
    const made = w.keys.get(id)
    if (!made || id === held) continue
    if (!failure.includes(id.slice(-4)) && !failure.includes(made.name!)) {
      problems.push(`stray key ${id.slice(-4)} not named`)
    }
  }
  for (const { fileName } of w.versions) {
    if (!failure.includes(fileName.split("/")[0])) {
      problems.push("trial files left and not named")
    }
  }
  return problems
}

test("no failure of one or two steps leaves a stray key, or an unproven one on the NAS", async () => {
  const check = async (faults: Fault[]) => {
    const w = world()
    info.mockClear()
    process.env.B2_ITEM_VERSION = String(w.item.version)
    const first = await attempt(w, faults)
    const after = broken(w, first.failure)
    const held = field(w, "b2-key-id")!
    const proven = w.created.includes(held)
    const created = w.created.length
    const stray = w.versions.length
    inspect(w)
    const again = await attempt(w, [])
    if (again.failure) after.push(`the next run failed: ${again.failure}`)
    if (w.nas.account !== field(w, "b2-key-id")) after.push("not switched")
    if (!w.proven.has(w.nas.account)) after.push("switched to an unproven key")
    if (proven && w.created.length !== created) after.push("created again")
    if (w.versions.length !== stray) after.push("the next run left files")
    return { ...first, problems: after }
  }

  const clean = await check([])
  expect(clean.problems).toEqual([])
  expect(clean.steps).toBeGreaterThan(20)
  // The test write, the request for a key and the save.
  expect(clean.canBeLate).toHaveLength(3)
  const kinds = (at: number, canBeLate: number[]): Fault[] =>
    (["refused", "lost", "late"] as const)
      .filter((kind) => kind !== "late" || canBeLate.includes(at))
      .map((kind) => ({ at, kind }))
  const found: unknown[] = []
  let pairs = 0
  for (let at = 0; at < clean.steps; at++) {
    for (const first of kinds(at, clean.canBeLate)) {
      const one = await check([first])
      if (one.problems.length) found.push([first, one.problems])
      for (let then = at + 1; then < one.steps; then++) {
        for (const second of kinds(then, one.canBeLate)) {
          const two = await check([first, second])
          if (two.problems.length) found.push([first, second, two.problems])
          pairs++
        }
      }
    }
  }
  expect(found.slice(0, 5)).toEqual([])
  expect(pairs).toBeGreaterThan(200)
}, 240_000)
