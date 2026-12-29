import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { syncCapabilities } from "./b2-sync-key"

/**
 * nx run truenas:b2-key-switch: moves TrueNAS's cloud syncs to a Backblaze
 * application key that is limited to their bucket and cannot delete file
 * versions. It creates the key when 1Password does not hold one yet, proves with
 * rclone that it can sync and cannot delete, saves it to truenas/b2-key-id and
 * truenas/b2-key and applies it to the NAS. A key that fails before 1Password
 * holds it is deleted again, and nothing else changes. No key is printed or put
 * on a command line.
 */

const keyName = "smith-simms-family-truenas-sync"
const defaultBucket = "smith-simms-family-truenas"
// tasks/credentials.yml and vars/cloudsync.yml name the same credential.
const credentialName = "Backblaze B2"
const authorizeUrl = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"
// Where 1Password's SSH agent listens on a Mac.
const agentSocket =
  "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
// To create the key, delete it again should it fail, and remove what the trial
// stored.
const parentNeeds = [
  "writeKeys",
  "deleteKeys",
  "deleteFiles",
  "listBuckets",
  "listFiles",
]
// Runs on the NAS, so the credential's key never leaves it.
const nasKeyIdCommand = `midclt call cloudsync.credentials.query | python3 -c 'import json, sys
print(next(c["provider"]["account"] for c in json.load(sys.stdin) if c["name"] == "${credentialName}"))'`

type Key = { id: string; key: string }

type Account = {
  accountId: string
  apiUrl: string
  token: string
  capabilities: string[]
  buckets: { id: string; name: string | null }[] | null
  namePrefix: string | null
}

type Run = (
  command: string,
  args: string[],
  options?: { input?: string; env?: Record<string, string> },
) => { status: number | null; stdout: string; stderr: string }

type Ports = { fetch: typeof fetch; run: Run; playbook: typeof runPlaybook }

const realPorts: Ports = {
  fetch: (input, init) => fetch(input, init),
  run: (command, args, options) => {
    const result = spawnSync(command, args, {
      input: options?.input,
      env: { ...process.env, ...options?.env },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    }
  },
  playbook: runPlaybook,
}

/** A key id is not a secret, but its ending is enough to tell keys apart. */
const ending = (id: string): string => `...${id.slice(-4)}`

// What a failing command says can quote a key, so it is not repeated.
const must = (
  run: Run,
  what: string,
  command: string,
  args: string[],
  options?: Parameters<Run>[2],
): string => {
  const result = run(command, args, options)
  if (result.status !== 0) {
    throw new Error(`${what} failed: ${command} exited ${result.status}.`)
  }
  return result.stdout
}

const parsed = (what: string, text: string): any => {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${what} answered with something that is not JSON.`)
  }
}

const b2 = async (
  ports: Ports,
  url: string,
  authorization: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: any }> => {
  const response = await ports.fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: authorization,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
    redirect: "manual",
  })
  // A parse error would quote the answer, which holds a token.
  return {
    status: response.status,
    body: parsed("Backblaze", await response.text()),
  }
}

const call = async (
  ports: Ports,
  account: Account,
  name: string,
  body: Record<string, unknown>,
): Promise<any> => {
  const response = await b2(
    ports,
    `${account.apiUrl}/b2api/v4/${name}`,
    account.token,
    body,
  )
  if (response.status !== 200) {
    throw new Error(
      `Backblaze refused ${name}: ${response.status} ${response.body.code}`,
    )
  }
  return response.body
}

/** Signs in with a key. Undefined when Backblaze no longer accepts it. */
const authorize = async (
  ports: Ports,
  key: Key,
): Promise<Account | undefined> => {
  const response = await b2(
    ports,
    authorizeUrl,
    `Basic ${Buffer.from(`${key.id}:${key.key}`).toString("base64")}`,
  )
  if (response.status === 401) return undefined
  if (response.status !== 200) {
    throw new Error(
      `Backblaze refused to sign in the key ${ending(key.id)}: ${response.status} ${response.body.code}`,
    )
  }
  const { apiUrl, allowed } = response.body.apiInfo.storageApi
  return {
    accountId: response.body.accountId,
    apiUrl,
    token: response.body.authorizationToken,
    capabilities: allowed.capabilities,
    buckets: allowed.buckets,
    namePrefix: allowed.namePrefix,
  }
}

/** Whether the key has exactly a sync's rights, on this bucket alone. */
const isNarrow = (account: Account, bucket: string): boolean =>
  account.capabilities.length === syncCapabilities.length &&
  syncCapabilities.every((c) => account.capabilities.includes(c)) &&
  account.namePrefix === null &&
  account.buckets?.length === 1 &&
  account.buckets[0].name === bucket

const describe = (account: Account | undefined): string => {
  if (!account) return "refused by Backblaze"
  const where = account.buckets
    ? account.buckets.map((b) => b.name ?? b.id).join(", ")
    : "every bucket"
  return `${where}; ${[...account.capabilities].sort().join(", ")}`
}

const readOptional = async (
  configurationApi: ConfigurationApi<Configuration>,
  name: "truenas/b2-key-id" | "truenas/b2-key" | "truenas/b2-bucket",
): Promise<string | undefined> => {
  try {
    return (await configurationApi.get(name)) || undefined
  } catch {
    return undefined
  }
}

/**
 * The key ID the NAS's credential holds, over SSH with Andrew's key alone, after
 * a signing request made 1Password show its approval prompt. Without a signed
 * request ssh never starts.
 */
const nasKeyId = async (
  ports: Ports,
  configurationApi: ConfigurationApi<Configuration>,
  destination: string,
): Promise<() => string> => {
  let publicKey: string
  try {
    publicKey = await configurationApi.get("andrew-mbp/public-key")
  } catch {
    throw new Error(
      "Nothing changed: save the public key that logs in to the NAS as andrew-mbp/public-key.",
    )
  }
  const env = { SSH_AUTH_SOCK: path.join(os.homedir(), agentSocket) }
  const login = <T>(use: (file: string) => T): T => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-login-"))
    try {
      const file = path.join(folder, "login.pub")
      fs.writeFileSync(file, `${publicKey.trim()}\n`)
      return use(file)
    } finally {
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }
  login((file) =>
    must(
      ports.run,
      "Nothing changed: the signing request with andrew-mbp/public-key",
      "ssh-keygen",
      ["-Y", "sign", "-n", "home-ops", "-f", file],
      { input: "truenas:b2-key-switch: log in to the NAS\n", env },
    ),
  )
  return () =>
    login((file) =>
      // IdentitiesOnly still offers every IdentityFile a configuration names, so
      // none is read. Without one, host keys are checked against known_hosts.
      must(
        ports.run,
        "Reading the NAS's key ID",
        "ssh",
        [
          "-F",
          "none",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "UpdateHostKeys=no",
          "-o",
          "IdentityAgent=SSH_AUTH_SOCK",
          "-o",
          "IdentitiesOnly=yes",
          "-i",
          file,
          destination,
          nasKeyIdCommand,
        ],
        { env },
      ).trim(),
    )
}

/**
 * The account that creates the key: 1Password's truenas key when it may, else
 * the key whose two 1Password references the environment names.
 */
const parentAccount = async (
  ports: Ports,
  stored: Account | undefined,
): Promise<Account> => {
  const missing = (account: Account) =>
    parentNeeds.filter((c) => !account.capabilities.includes(c))
  if (stored && missing(stored).length === 0) return stored
  const idRef = process.env.B2_ADMIN_KEY_ID_REF
  const keyRef = process.env.B2_ADMIN_KEY_REF
  if (!idRef || !keyRef) {
    throw new Error(
      "Nothing changed: 1Password's truenas key cannot create keys. Set B2_ADMIN_KEY_ID_REF and B2_ADMIN_KEY_REF to the 1Password references of a key that can, such as op://<vault>/<item>/<field>.",
    )
  }
  const read = (ref: string) =>
    must(ports.run, "Nothing changed: reading the admin key", "op", [
      "read",
      "--no-newline",
      ref,
    ])
  const account = await authorize(ports, {
    id: read(idRef),
    key: read(keyRef),
  })
  if (!account || missing(account).length > 0) {
    const why = account
      ? `missing ${missing(account).join(", ")}`
      : "refused by Backblaze"
    throw new Error(
      `Nothing changed: the key that B2_ADMIN_KEY_REF names is ${why}.`,
    )
  }
  return account
}

/**
 * Proves the key with the program TrueNAS syncs with, in a folder of its own:
 * upload, then a change, a removal and a new modification time, then an attempt
 * to delete a stored version, which Backblaze must refuse. `cleaner` removes
 * what the trial stored.
 */
const trial = async (
  ports: Ports,
  key: Key,
  account: Account,
  cleaner: Account,
): Promise<void> => {
  const { id: bucketId, name: bucket } = account.buckets![0]
  const prefix = `_key-trial-${randomBytes(6).toString("hex")}`
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-trial-"))
  const env: Record<string, string> = {
    // Only this remote: not the settings of whoever runs it.
    RCLONE_CONFIG: os.devNull,
    RCLONE_CONFIG_TRIAL_TYPE: "b2",
    RCLONE_CONFIG_TRIAL_ACCOUNT: key.id,
    RCLONE_CONFIG_TRIAL_KEY: key.key,
  }
  const remote = `trial:${bucket}/${prefix}`
  const rclone = (args: string[]): string =>
    must(
      ports.run,
      "The trial",
      "rclone",
      // As TrueNAS runs a B2 sync.
      [...args, "--fast-list"],
      { env },
    )
  const file = (name: string) => path.join(folder, name)
  const versions = async (as: Account): Promise<any[]> =>
    (
      await call(ports, as, "b2_list_file_versions", {
        bucketId,
        prefix: `${prefix}/`,
      })
    ).files

  try {
    for (const name of ["changed", "removed", "touched"]) {
      fs.writeFileSync(file(name), `${name}\n`)
    }
    rclone(["sync", folder, remote])
    fs.writeFileSync(file("changed"), "changed again\n")
    fs.rmSync(file("removed"))
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(file("touched"), later, later)
    rclone(["sync", folder, remote])

    const listed = rclone(["lsf", remote]).split("\n").filter(Boolean).sort()
    if (listed.join() !== "changed,touched") {
      throw new Error(`After the sync the folder holds: ${listed.join(", ")}`)
    }
    const removed = (await versions(account)).filter(
      (v) => v.fileName === `${prefix}/removed`,
    )
    const upload = removed.find((v) => v.action === "upload")
    if (!upload || !removed.some((v) => v.action === "hide")) {
      throw new Error("The removed file was not hidden with its version kept")
    }
    const deletion = await b2(
      ports,
      `${account.apiUrl}/b2api/v4/b2_delete_file_version`,
      account.token,
      { fileName: upload.fileName, fileId: upload.fileId },
    )
    if (deletion.status !== 401) {
      throw new Error(
        `Deleting a stored version was not refused: ${deletion.status}`,
      )
    }
    logger.info(
      "Trial passed: rclone synced, the removed file was hidden with its version kept, and deleting a version was refused.",
    )
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
    for (const version of await versions(cleaner)) {
      await call(ports, cleaner, "b2_delete_file_version", {
        fileName: version.fileName,
        fileId: version.fileId,
      })
    }
  }
}

const fieldValue = (field: any): string =>
  JSON.stringify([field.label, field.value])

/**
 * Writes the key into the truenas item. The item goes to `op` and back on
 * standard input and output, so no value is in an argument or a file.
 * `onWritten` runs once 1Password may hand the key to a deploy.
 */
const save = (
  ports: Ports,
  vault: string,
  key: Key,
  onWritten: () => void,
): void => {
  const read = () =>
    parsed(
      "1Password",
      must(ports.run, "Reading the truenas item", "op", [
        "item",
        "get",
        "truenas",
        "--vault",
        vault,
        "--format",
        "json",
      ]),
    )
  const item = read()
  const set = (label: string, value: string, type: string) => {
    const fields = item.fields.filter((f: any) => f.label === label)
    if (fields.length > 1) {
      throw new Error(`The truenas item has more than one field ${label}`)
    }
    if (fields.length === 1) fields[0].value = value
    else item.fields.push({ id: label, label, type, value })
  }
  set("b2-key-id", key.id, "STRING")
  set("b2-key", key.key, "CONCEALED")
  must(
    ports.run,
    "Saving the key to the truenas item",
    "op",
    ["item", "edit", "truenas", "--vault", vault],
    { input: JSON.stringify(item) },
  )
  onWritten()

  const saved = new Set(read().fields.map(fieldValue))
  const lost = item.fields.filter((f: any) => !saved.has(fieldValue(f)))
  if (lost.length > 0) {
    throw new Error(
      `1Password does not hold these fields as written: ${lost.map((f: any) => f.label).join(", ")}. The item's history in 1Password has the earlier values.`,
    )
  }
}

/** A new key for the syncs, proved and saved, or deleted again. */
const createKey = async (
  ports: Ports,
  parent: Account,
  bucket: string,
  vault: string,
): Promise<Key> => {
  const { buckets } = await call(ports, parent, "b2_list_buckets", {
    accountId: parent.accountId,
    bucketName: bucket,
  })
  if (buckets.length !== 1) throw new Error(`No bucket ${bucket}`)
  const made = await call(ports, parent, "b2_create_key", {
    accountId: parent.accountId,
    keyName,
    capabilities: syncCapabilities,
    bucketIds: [buckets[0].bucketId],
  })
  const key = { id: made.applicationKeyId, key: made.applicationKey }
  logger.info(`Created the key ${ending(key.id)}.`)
  let saved = false
  try {
    const account = await authorize(ports, key)
    if (!account || !isNarrow(account, bucket)) {
      throw new Error(
        `The key ${ending(key.id)} is not limited as expected: ${describe(account)}`,
      )
    }
    await trial(ports, key, account, parent)
    save(ports, vault, key, () => (saved = true))
  } catch (error) {
    // A key 1Password holds stays: a deploy may already apply it.
    if (!saved) {
      await call(ports, parent, "b2_delete_key", { applicationKeyId: key.id })
      logger.info(
        `Deleted the key ${ending(key.id)} again. The NAS is unchanged.`,
      )
    }
    throw error
  }
  return key
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  ports: Ports = realPorts,
): Promise<void> => {
  const vault = process.env.OP_VAULT
  if (!vault) throw new Error("Set OP_VAULT to the vault of the truenas item.")
  // Before anything is created: the trial needs it.
  must(ports.run, "Nothing changed: finding rclone", "rclone", ["version"])

  const ip = await configurationApi.get("truenas/ip")
  const username = await configurationApi.get("truenas/username")
  const bucket =
    (await readOptional(configurationApi, "truenas/b2-bucket")) ?? defaultBucket
  const id = await readOptional(configurationApi, "truenas/b2-key-id")
  const secret = await readOptional(configurationApi, "truenas/b2-key")
  const stored = id && secret ? { id, key: secret } : undefined
  const storedAccount = stored ? await authorize(ports, stored) : undefined

  const readNasKeyId = await nasKeyId(
    ports,
    configurationApi,
    `${username}@${ip}`,
  )
  logger.info(
    `The NAS credential "${credentialName}" uses the key ${ending(readNasKeyId())}.`,
  )

  let key: Key
  if (stored && storedAccount && isNarrow(storedAccount, bucket)) {
    logger.info(
      `1Password already holds the narrow key ${ending(stored.id)}; applying it.`,
    )
    key = stored
  } else {
    const parent = await parentAccount(ports, storedAccount)
    key = await createKey(ports, parent, bucket, vault)
  }

  // tasks/credentials.yml reads these, as in scripts/deploy.ts.
  process.env.TRUENAS_B2_KEY_ID = key.id
  process.env.TRUENAS_B2_KEY = key.key
  try {
    await ports.playbook(
      path.join(__dirname, "..", "src", "deploy", "b2-credential.yml"),
      [ip],
      { ansible_user: username },
    )
  } finally {
    delete process.env.TRUENAS_B2_KEY_ID
    delete process.env.TRUENAS_B2_KEY
  }
  if (readNasKeyId() !== key.id) {
    throw new Error(
      `The NAS credential still is not the key ${ending(key.id)}. 1Password holds the new key; run this again.`,
    )
  }
  logger.info(
    `Done. The NAS credential "${credentialName}" uses the key ${ending(key.id)}. No old key was revoked.`,
  )
}

export default run
export type { Ports }
