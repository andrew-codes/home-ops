// Source: the ask for a temporary key that only reads the TrueNAS bucket, with no
// write or delete right, that ends by itself after 14 days, is kept in 1Password
// where a reviewed job reads it, and is never shown.
import fs from "node:fs"
import path from "node:path"

const info = jest.fn()
jest.mock("@ha/logger", () => ({ logger: { info } }))

import run, { type Ports } from "../b2-read-key"

// Where the reviewed job reads the key.
const jobReads: string[] = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../../../../scripts/bin/home-ops-jobs.json"),
    "utf8",
  ),
)["truenas:b2-read"].reads

const bucketName = "smith-simms-family-truenas"
const bucketId = "98599c3ea130c1c8a3110819"

// Capabilities as Backblaze's Application Keys page lists the account's keys.
const wideCapabilities = [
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
const licenseCapabilities = ["listBuckets", "listFiles", "readFiles"]

const wideId = "00089ce10183189000000000b"
const otherId = "00089ce101831890000000011"
const newId = "00089ce101831890000000012"
const secrets = ["secret-wide-000b", "secret-other-0011", "secret-new-0012"]

type World = {
  keys: Map<string, { secret: string; capabilities: string[] }>
  stored: { id: string; key: string }
  nas: { account: string; key: string }
  item?: { title: string; fields: any[] }
  lifetimes: number[]
  commands: string[]
  refuseStore?: boolean
}

const world = (stored = wideId, nas = wideId): World => {
  const keys = new Map([
    [wideId, { secret: secrets[0], capabilities: wideCapabilities }],
    [otherId, { secret: secrets[1], capabilities: licenseCapabilities }],
  ])
  return {
    keys,
    stored: { id: stored, key: keys.get(stored)!.secret },
    nas: { account: nas, key: keys.get(nas)!.secret },
    lifetimes: [],
    commands: [],
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status })
const unauthorized = () =>
  json(401, { status: 401, code: "unauthorized", message: "" })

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
      const limited = id === newId
      return json(200, {
        accountId: "89ce10183189",
        authorizationToken: `token:${id}`,
        apiInfo: {
          storageApi: {
            apiUrl: "https://api004.backblazeb2.com",
            downloadUrl: "https://f004.backblazeb2.com",
            allowed: {
              buckets: limited ? [{ id: bucketId, name: bucketName }] : null,
              capabilities: key.capabilities,
              namePrefix: null,
            },
          },
        },
      })
    }
    const body = JSON.parse(init.body)
    const key = w.keys.get(auth.slice("token:".length))
    const may = (capability: string) => key?.capabilities.includes(capability)
    if (name === "b2_list_buckets" && may("listBuckets")) {
      return json(200, { buckets: [{ bucketId, bucketName }] })
    }
    if (name === "b2_create_key" && may("writeKeys")) {
      w.lifetimes.push(body.validDurationInSeconds)
      w.keys.set(newId, {
        secret: secrets[2],
        capabilities: body.capabilities,
      })
      return json(200, {
        applicationKeyId: newId,
        applicationKey: secrets[2],
      })
    }
    if (name === "b2_delete_key" && may("deleteKeys")) {
      w.keys.delete(body.applicationKeyId)
      return json(200, {})
    }
    return unauthorized()
  }

const fakeRun =
  (w: World): Ports["run"] =>
  (command, args, options) => {
    w.commands.push([command, ...args].join(" "))
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
    if (command === "ssh") {
      return ok(
        JSON.stringify([
          {
            id: 1,
            name: "Backblaze B2",
            provider: { type: "B2", ...w.nas },
          },
        ]),
      )
    }
    if (args[1] === "list") {
      return ok(
        JSON.stringify([
          { title: "truenas" },
          ...(w.item ? [{ title: w.item.title }] : []),
        ]),
      )
    }
    if (args[1] === "get") return ok(JSON.stringify(w.item))
    if (w.refuseStore) {
      return { status: 1, stdout: "", stderr: "not allowed to create" }
    }
    w.item = JSON.parse(options!.input!)
    return ok()
  }

const config = (w: World) =>
  ({
    get: async (name: string) => {
      const values: Record<string, string> = {
        "truenas/ip": "192.0.2.5",
        "truenas/username": "admin",
        "truenas/b2-key-id": w.stored.id,
        "truenas/b2-key": w.stored.key,
      }
      return values[name]
    },
  }) as never

const command = (w: World) =>
  run(config(w), undefined, undefined, {
    fetch: fakeFetch(w),
    run: fakeRun(w),
  })

const env = process.env
beforeEach(() => {
  process.env = { ...env, OP_VAULT: "home-ops" }
})
afterAll(() => {
  process.env = env
})

const expectNoSecretShown = (w: World) => {
  const shown = [...info.mock.calls.flat(), ...w.commands].join("\n")
  for (const secret of secrets) expect(shown).not.toContain(secret)
}

test("stores a 14 day key that only reads, once", async () => {
  const w = world()
  await command(w)
  await command(w)

  expect(w.keys.get(newId)!.capabilities).toEqual([
    "listBuckets",
    "listFiles",
    "readFiles",
    "readBucketLifecycleRules",
  ])
  expect(w.lifetimes).toEqual([14 * 86400])
  expect(
    w.item!.fields.map((f) => [
      `op://home-ops/${w.item!.title}/${f.label}`,
      f.value,
    ]),
  ).toEqual([
    [jobReads[0], newId],
    [jobReads[1], secrets[2]],
  ])
  expect(w.commands.filter((c) => c.startsWith("ssh"))).toEqual([])
  expectNoSecretShown(w)
})

test("uses the NAS's key when 1Password's may not create one", async () => {
  const w = world(otherId, wideId)
  await command(w)

  expect(w.item!.fields.map((f) => f.value)).toEqual([newId, secrets[2]])
  expectNoSecretShown(w)
})

test("changes nothing when neither key may create one", async () => {
  const w = world(otherId, otherId)

  await expect(command(w)).rejects.toThrow("Nothing changed")
  expect(w.keys.size).toBe(2)
  expect(w.item).toBeUndefined()
})

test("removes the key again when 1Password refuses to store it", async () => {
  const w = world()
  w.refuseStore = true

  await expect(command(w)).rejects.toThrow("not allowed to create")
  expect(w.keys.has(newId)).toBe(false)
})
