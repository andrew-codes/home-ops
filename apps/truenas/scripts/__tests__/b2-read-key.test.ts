// Source: the ask for a temporary key that only reads the TrueNAS bucket, with no
// write or delete right, that ends by itself after 14 days, is kept in 1Password
// where a reviewed job reads it, and is never shown.
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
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
const readCapabilities = ["listBuckets", "listFiles", "readFiles"]
// What Backblaze's b2_create_key accepts beyond the wide key's.
const otherCapabilities = [
  "listAllBucketNames",
  "readBucketEncryption",
  "readBucketLogging",
  "readBucketNotifications",
  "readBucketReplications",
  "readBucketRetentions",
  "readFileLegalHolds",
  "readFileRetentions",
  "writeBucketEncryption",
  "writeBucketLogging",
  "writeBucketNotifications",
  "writeBucketReplications",
  "writeBucketRetentions",
  "writeFileLegalHolds",
  "writeFileRetentions",
]
const knownCapabilities = [...wideCapabilities, ...otherCapabilities]
const now = Date.now()
const day = 86400000
// andrew-mbp/public-key, the half a signing request names.
const publicKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"

const wideId = "00089ce10183189000000000b"
const otherId = "00089ce101831890000000011"
const newId = "00089ce101831890000000012"
const secrets = ["secret-wide-000b", "secret-other-0011", "secret-new-0012"]

type Held = {
  secret: string
  capabilities: string[]
  bucketIds?: string[]
  expiresAt?: number
}

type World = {
  keys: Map<string, Held>
  stored: { id: string; key: string }
  nas: { account: string; key: string }
  item?: { title: string; fields: any[] }
  lifetimes: number[]
  commands: string[]
  refuseStore?: boolean
  signed: { publicKey: string; socket: string }[]
  refuseSigning?: boolean
  unsavedPublicKey?: boolean
  sshFails?: string
  signingSays?: string
  savedPublicKey?: string
  ssh?: { signed: string; effective: string[] }
}

const world = (stored = wideId, nas = wideId): World => {
  const keys = new Map<string, Held>([
    [wideId, { secret: secrets[0], capabilities: wideCapabilities }],
    [otherId, { secret: secrets[1], capabilities: readCapabilities }],
  ])
  return {
    keys,
    stored: { id: stored, key: keys.get(stored)!.secret },
    nas: { account: nas, key: keys.get(nas)!.secret },
    lifetimes: [],
    commands: [],
    signed: [],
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
      return json(200, {
        applicationKeyExpirationTimestamp: key.expiresAt ?? null,
        accountId: "89ce10183189",
        authorizationToken: `token:${id}`,
        apiInfo: {
          storageApi: {
            apiUrl: "https://api004.backblazeb2.com",
            downloadUrl: "https://f004.backblazeb2.com",
            allowed: {
              buckets:
                key.bucketIds?.map((bucket) => ({
                  id: bucket,
                  name: bucket === bucketId ? bucketName : null,
                })) ?? null,
              capabilities: key.capabilities,
              namePrefix: null,
            },
          },
        },
      })
    }
    expect(init.headers["Content-Type"]).toBe("application/json")
    const body = JSON.parse(init.body)
    const key = w.keys.get(auth.slice("token:".length))
    const may = (capability: string) => key?.capabilities.includes(capability)
    if (name === "b2_list_buckets" && may("listBuckets")) {
      return json(200, { buckets: [{ bucketId, bucketName }] })
    }
    if (name === "b2_create_key" && may("writeKeys")) {
      if (
        !body.capabilities.every((c: string) => knownCapabilities.includes(c))
      ) {
        return json(400, { status: 400, code: "bad_request", message: "" })
      }
      w.lifetimes.push(body.validDurationInSeconds)
      w.keys.set(newId, {
        secret: secrets[2],
        capabilities: body.capabilities,
        bucketIds: body.bucketIds,
        expiresAt: now + body.validDurationInSeconds * 1000,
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

// What these arguments come to under a configuration that names a second key,
// as a person's own may. ssh -G prints it and connects to nothing; it has to run
// while the signed key's file still exists.
const effectiveSsh = (args: string[]): string[] => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "b2-ssh-"))
  const config = path.join(directory, "config")
  fs.writeFileSync(config, "Host *\n  IdentityFile /another/key\n")
  const printed = execFileSync("ssh", ["-G", "-F", config, ...args], {
    encoding: "utf8",
  })
  fs.rmSync(directory, { recursive: true })
  return printed.split("\n")
}

const fakeRun =
  (w: World): Ports["run"] =>
  (command, args, options) => {
    w.commands.push([command, ...args].join(" "))
    if (command === "ssh-keygen") {
      w.signed.push({
        publicKey: fs.readFileSync(args.at(-1)!, "utf8"),
        socket: options!.env!.SSH_AUTH_SOCK,
      })
      if (!w.refuseSigning) return { status: 0, stdout: "", stderr: "" }
      if (w.signingSays) {
        return { status: 255, stdout: "", stderr: w.signingSays }
      }
      // The real ssh-keygen, with no agent to reach, for what it says.
      return spawnSync(command, args, {
        input: options!.input,
        env: { ...process.env, SSH_AUTH_SOCK: "/nonexistent" },
        encoding: "utf8",
      })
    }
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" })
    if (command === "ssh") {
      w.ssh = {
        signed: args[args.indexOf("-i") + 1],
        effective: effectiveSsh(args),
      }
      // The login offers the key that was asked for, and no other.
      expect(args).toContain("IdentitiesOnly=yes")
      expect(fs.readFileSync(args[args.indexOf("-i") + 1], "utf8")).toBe(
        w.signed.at(-1)!.publicKey,
      )
      expect(options!.env!.SSH_AUTH_SOCK).toBe(w.signed.at(-1)!.socket)
      // What ssh or midclt says on failing can quote the credential.
      if (w.sshFails) return { status: 1, stdout: "", stderr: w.sshFails }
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
      return { status: 1, stdout: "", stderr: `refused ${options!.input}` }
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
        "andrew-mbp/public-key": w.savedPublicKey ?? publicKey,
      }
      if (name === "andrew-mbp/public-key" && w.unsavedPublicKey) {
        throw new Error("not saved")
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

  expect(w.keys.get(newId)!.capabilities).toEqual(readCapabilities)
  expect(w.keys.get(newId)!.bucketIds).toEqual([bucketId])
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
  expect(w.signed).toEqual([
    {
      publicKey: `${publicKey}\n`,
      socket: expect.stringMatching(/com\.1password\/t\/agent\.sock$/),
    },
  ])
  expect(
    w.commands.map((c) => c.split(" ")[0]).filter((c) => c.startsWith("ssh")),
  ).toEqual(["ssh-keygen", "ssh"])
  // Only the named credential leaves the NAS.
  expect(w.commands.find((c) => c.startsWith("ssh "))).toContain(
    `cloudsync.credentials.query '[["name","=","Backblaze B2"]]'`,
  )
  expect(info).toHaveBeenCalledWith(
    "1Password's key ...0011 may not create keys, so the NAS's key is read over SSH.",
  )
  expectNoSecretShown(w)
})

test.each<[string, Partial<Held>]>([
  [
    "lacks a right",
    { capabilities: ["listBuckets", "listFiles"], expiresAt: now + day },
  ],
  [
    "has another right",
    {
      capabilities: [...readCapabilities, "listAllBucketNames"],
      expiresAt: now + day,
    },
  ],
  ["never ends", {}],
  ["ends after more than 14 days", { expiresAt: now + 30 * day }],
])("replaces a stored key that %s", async (_case, held) => {
  const w = world()
  w.keys.set(otherId, {
    secret: secrets[1],
    capabilities: readCapabilities,
    bucketIds: [bucketId],
    ...held,
  })
  w.item = {
    title: "truenas-b2-verify",
    fields: [
      { label: "key-id", value: otherId },
      { label: "application-key", value: secrets[1] },
    ],
  }
  await command(w)

  expect(w.item.fields.map((f) => f.value)).toEqual([newId, secrets[2]])
})

test("offers SSH no identity that a configuration names", async () => {
  const w = world(otherId, wideId)
  await command(w)

  const { signed, effective } = w.ssh!
  expect(effective.filter((l) => l.startsWith("identityfile "))).toEqual([
    `identityfile ${signed}`,
  ])
  expect(effective).toContain("identitiesonly yes")
  expect(effective).toContain("stricthostkeychecking true")
  // Nor does a login change what is trusted.
  expect(effective).toContain("updatehostkeys false")
})

test.each<[string, Partial<World>]>([
  ["is refused", { refuseSigning: true }],
  ["has no public key to name", { unsavedPublicKey: true }],
])("starts no SSH when the signing request %s", async (_case, failure) => {
  const w = Object.assign(world(otherId, wideId), failure)

  await expect(command(w)).rejects.toThrow("Nothing changed")
  expect(w.commands.filter((c) => c.startsWith("ssh "))).toEqual([])
  expect(w.keys.size).toBe(2)
})

// Intent: a failed signing request names its cause; a run stopped here without one.
test.each<[string, Partial<World>, string]>([
  [
    "no agent holds the key",
    {},
    "It found no such key in 1Password's SSH agent",
  ],
  [
    "the saved field is no public key",
    { savedPublicKey: "not a key" },
    "The saved field is not a public key.",
  ],
  [
    "the agent refuses",
    // As ssh-keygen 9.6 printed it for an agent whose confirmation was denied.
    {
      signingSays:
        "Signing data on standard input\nCouldn't sign message (signer): agent refused operation\nSigning (stdin) failed: agent refused operation\n",
    },
    "The agent refused to sign",
  ],
  [
    "something else fails",
    { signingSays: `unexpected: ${secrets[0]}` },
    "For a reason this command does not know.",
  ],
])("says why signing failed when %s", async (_case, failure, why) => {
  const w = Object.assign(world(otherId, wideId), failure, {
    refuseSigning: true,
  })

  const error: Error = await command(w).then(
    () => new Error("signed"),
    (e) => e,
  )
  expect(error.message).toContain(`ssh-keygen exited 255. ${why}`)
  expect(error.message).not.toContain(secrets[0])
})

test("repeats nothing an SSH failure says", async () => {
  const w = world(otherId, wideId)
  w.sshFails = `midclt: key ${secrets[0]}`

  await expect(command(w)).rejects.toThrow(
    "Reading the NAS's credential failed: ssh exited 1.",
  )
  await expect(command(w)).rejects.not.toThrow(secrets[0])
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

  // The stand-in's error holds the item it was given, so the new key.
  await expect(command(w)).rejects.toThrow(
    "Storing the key in truenas-b2-verify failed: op exited 1.",
  )
  expect(w.keys.has(newId)).toBe(false)
  expectNoSecretShown(w)
})
