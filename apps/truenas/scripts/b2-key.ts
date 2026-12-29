import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parse } from "yaml"

import { backblazeAddress, syncBuckets, syncCapabilities } from "./b2-sync-key"

/**
 * nx run truenas:b2-key-switch: moves TrueNAS's cloud syncs to a Backblaze
 * application key that is limited to their bucket and cannot delete file
 * versions. It creates the key when 1Password does not hold one yet, proves with
 * rclone that it can sync and cannot delete, saves it to truenas/b2-key-id and
 * truenas/b2-key and applies it to the NAS. truenas/b2-key-trial-id names the
 * key that passed the trial. A new key that 1Password does not come to hold is
 * deleted again, or named in the error when that cannot be confirmed. No key is
 * printed or put on a command line.
 */

// Each attempt adds its own ending, so that a key whose creation got no answer
// can be found without touching any other.
const keyNamePrefix = "smith-simms-family-truenas-sync"
// tasks/credentials.yml and vars/cloudsync.yml name the same credential.
const credentialName = "Backblaze B2"
const authorizeUrl = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account"
// Where 1Password's SSH agent listens on a Mac.
const agentSocket =
  "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock"
// To create the key, find and delete it again should that fail, and remove what
// the trial stored.
const parentNeeds = [
  "writeKeys",
  "listKeys",
  "deleteKeys",
  "deleteFiles",
  "listBuckets",
  "listFiles",
]
// Runs on the NAS, so the credential's key never leaves it. Cloud backup tasks
// use the same credentials as cloud sync tasks.
const nasStateCommand = `python3 -c 'import json, subprocess
def call(method):
    return json.loads(subprocess.check_output(["midclt", "call", method]))
credential = next(c for c in call("cloudsync.credentials.query") if c["name"] == "${credentialName}")
tasks = [[t["description"], t["credentials"]["name"], t["attributes"].get("bucket")]
         for method in ("cloudsync.query", "cloud_backup.query") for t in call(method)]
print(json.dumps({"keyId": credential["provider"]["account"], "tasks": tasks}))'`
// For reading and writing alike: the signed-for login alone, no configuration
// that could add another, and only a host that known_hosts already names.
// runPlaybook turns host key checking off, which the play's variables undo.
const sshOptions = [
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
]
const deployDir = path.join(__dirname, "..", "src", "deploy")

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
  options?: { input?: string; env?: Record<string, string | undefined> },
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

/** A failure that must not delete the key: 1Password may hold it. */
class Kept extends Error {}

const b2 = async (
  ports: Ports,
  url: string,
  authorization: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: any }> => {
  let status: number
  let text: string
  try {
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
    status = response.status
    text = await response.text()
  } catch (error: any) {
    // Never its message, which can quote a header.
    throw new Error(
      `Backblaze could not be reached (${error?.cause?.code ?? error?.name}).`,
    )
  }
  // A parse error would quote the answer, which holds a token.
  return { status, body: parsed("Backblaze", text) }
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
    throw new Error(`Backblaze refused ${name}: HTTP ${response.status}.`)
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
      `Backblaze refused to sign in the key ${ending(key.id)}: HTTP ${response.status}.`,
    )
  }
  const { apiUrl, allowed } = response.body.apiInfo.storageApi
  if (!backblazeAddress.test(apiUrl)) {
    throw new Error("Backblaze named an address that is not its own.")
  }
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
  name:
    | "truenas/b2-key-id"
    | "truenas/b2-key"
    | "truenas/b2-key-trial-id"
    | "truenas/b2-bucket",
): Promise<string | undefined> => {
  try {
    return (await configurationApi.get(name)) || undefined
  } catch {
    return undefined
  }
}

type NasState = {
  keyId: string
  tasks: [description: string, credential: string, bucket: string | null][]
}

/**
 * The NAS over SSH with Andrew's key alone, after a signing request made
 * 1Password show its approval prompt. Without a signed request ssh never starts.
 * `read` says which key the credential holds and what each task uploads to;
 * `apply` writes the credential.
 */
const nasAccess = async (
  ports: Ports,
  configurationApi: ConfigurationApi<Configuration>,
  user: string,
  host: string,
) => {
  let publicKey: string
  try {
    publicKey = await configurationApi.get("andrew-mbp/public-key")
  } catch {
    throw new Error(
      "Nothing changed: save the public key that logs in to the NAS as andrew-mbp/public-key.",
    )
  }
  const socket = path.join(os.homedir(), agentSocket)
  const env = { SSH_AUTH_SOCK: socket }
  const login = async <T>(use: (file: string) => T | Promise<T>) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "b2-key-login-"))
    try {
      const file = path.join(folder, "login.pub")
      fs.writeFileSync(file, `${publicKey.trim()}\n`)
      return await use(file)
    } finally {
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }
  await login((file) =>
    must(
      ports.run,
      "Nothing changed: the signing request with andrew-mbp/public-key",
      "ssh-keygen",
      ["-Y", "sign", "-n", "home-ops", "-f", file],
      { input: "truenas:b2-key-switch: log in to the NAS\n", env },
    ),
  )
  return {
    read: (): Promise<NasState> =>
      login((file) =>
        parsed(
          "The NAS",
          must(
            ports.run,
            "Reading the NAS's credential and tasks",
            "ssh",
            [...sshOptions, "-i", file, `${user}@${host}`, nasStateCommand],
            { env },
          ),
        ),
      ),
    apply: (key: Key): Promise<void> =>
      login(async (file) => {
        const agent = process.env.SSH_AUTH_SOCK
        process.env.SSH_AUTH_SOCK = socket
        // tasks/credentials.yml reads these, as in scripts/deploy.ts.
        process.env.TRUENAS_B2_KEY_ID = key.id
        process.env.TRUENAS_B2_KEY = key.key
        try {
          await ports.playbook(
            path.join(deployDir, "b2-credential.yml"),
            [host],
            {
              ansible_user: user,
              ansible_host_key_checking: true,
              ansible_ssh_args: sshOptions.join(" "),
            },
            file,
          )
        } finally {
          delete process.env.TRUENAS_B2_KEY_ID
          delete process.env.TRUENAS_B2_KEY
          if (agent === undefined) delete process.env.SSH_AUTH_SOCK
          else process.env.SSH_AUTH_SOCK = agent
        }
      }),
  }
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
  // A key pasted here instead of a reference would end up in op's arguments.
  const isReference = (ref: string | undefined): ref is string =>
    /^op:\/\/[^/]+\/.+/.test(ref ?? "")
  if (!isReference(idRef) || !isReference(keyRef)) {
    throw new Error(
      "Nothing changed: this needs a key that can create keys. Set B2_ADMIN_KEY_ID_REF and B2_ADMIN_KEY_REF to its 1Password references, such as op://<vault>/<item>/<field>, never to the values.",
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
  const env: Record<string, string | undefined> = {
    // Only this remote: none of the settings of whoever runs it, which can name
    // another endpoint or log the key.
    ...Object.fromEntries(
      Object.keys(process.env)
        .filter((name) => name.startsWith("RCLONE_"))
        .map((name) => [name, undefined]),
    ),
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

  const prove = async () => {
    for (const name of ["changed", "removed", "touched"]) {
      fs.writeFileSync(file(name), `${name}\n`)
    }
    rclone(["sync", folder, remote])
    fs.writeFileSync(file("changed"), "changed again\n")
    fs.rmSync(file("removed"))
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(file("touched"), later, later)
    rclone(["sync", folder, remote])

    const listed = parsed("rclone", rclone(["lsjson", remote]))
    const names = listed.map((f: any) => f.Path).sort()
    if (names.join() !== "changed,touched") {
      throw new Error(`After the sync the folder holds: ${names.join(", ")}`)
    }
    const touched = listed.find((f: any) => f.Path === "touched")
    if (!(Math.abs(Date.parse(touched.ModTime) - later.getTime()) < 1000)) {
      throw new Error("The sync did not store the new modification time")
    }
    if (
      rclone(["cat", `${remote}/changed`]) !== "changed again\n" ||
      rclone(["cat", `${remote}/touched`]) !== "touched\n"
    ) {
      throw new Error("The folder does not hold what the files hold")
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
    // An expired or unknown token answers 401 too, and shows nothing.
    if (deletion.status !== 401 || deletion.body.code !== "unauthorized") {
      throw new Error(
        `Deleting a stored version was not refused for the key's rights: HTTP ${deletion.status}.`,
      )
    }
    if (!(await versions(account)).some((v) => v.fileId === upload.fileId)) {
      throw new Error("The version whose deletion was refused is gone")
    }
    logger.info(
      "Trial passed: rclone synced, the removed file was hidden with its version kept, and deleting a version was refused.",
    )
  }

  /** Says what of the trial may still be stored. */
  const remove = async (): Promise<string | undefined> => {
    let left = 0
    try {
      for (const version of await versions(cleaner)) {
        await call(ports, cleaner, "b2_delete_file_version", {
          fileName: version.fileName,
          fileId: version.fileId,
        }).catch(() => left++)
      }
    } catch {
      return `The trial's files in ${bucket}/${prefix}/ could not be listed, so remove that folder on Backblaze.`
    }
    if (left > 0) {
      return `${left} file versions in ${bucket}/${prefix}/ could not be confirmed deleted, so remove that folder on Backblaze.`
    }
  }

  const failure = await prove().then(
    () => undefined,
    (error: Error) => error,
  )
  const left = await remove()
  fs.rmSync(folder, { recursive: true, force: true })
  if (failure || left) {
    throw new Error([failure?.message, left].filter(Boolean).join(" "))
  }
}

const fieldValue = (field: any): string =>
  JSON.stringify([field.label, field.value])

/**
 * Writes a key that passed the trial into the truenas item. The item goes to
 * `op` and back on standard input and output, so no value is in an argument or a
 * file. An edit can be committed and its answer lost, so the item as read back
 * decides, and a key that 1Password may hold is reported as Kept.
 */
const save = (ports: Ports, vault: string, key: Key): void => {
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
  set("b2-key-trial-id", key.id, "STRING")

  let editFailure: unknown
  try {
    must(
      ports.run,
      "Saving the key to the truenas item",
      "op",
      ["item", "edit", "truenas", "--vault", vault],
      { input: JSON.stringify(item) },
    )
  } catch (error) {
    editFailure = error
  }
  let fields: any[]
  try {
    fields = read().fields
  } catch {
    throw new Kept(
      `The truenas item could not be read back, so 1Password may hold the key ${ending(key.id)}, which therefore stays on Backblaze. Run this again.`,
    )
  }
  const holdsIt = fields.some((f) => f.value === key.id || f.value === key.key)
  if (editFailure && !holdsIt) throw editFailure

  const saved = new Set(fields.map(fieldValue))
  const lost = item.fields.filter((f: any) => !saved.has(fieldValue(f)))
  if (lost.length > 0) {
    throw new Kept(
      `1Password does not hold these fields as written: ${lost.map((f: any) => f.label).join(", ")}. The key ${ending(key.id)} stays on Backblaze. The item's history in 1Password has the earlier values.`,
    )
  }
}

/** After a request to create a key that got no usable answer. */
const removeUnanswered = async (
  ports: Ports,
  parent: Account,
  keyName: string,
): Promise<string> => {
  try {
    let start: string | undefined
    do {
      const page = await call(ports, parent, "b2_list_keys", {
        accountId: parent.accountId,
        maxKeyCount: 1000,
        ...(start && { startApplicationKeyId: start }),
      })
      const made = page.keys.find((k: any) => k.keyName === keyName)
      if (made) {
        await call(ports, parent, "b2_delete_key", {
          applicationKeyId: made.applicationKeyId,
        })
        return `The key ${ending(made.applicationKeyId)} was made all the same and is deleted again.`
      }
      start = page.nextApplicationKeyId ?? undefined
    } while (start)
    return `Backblaze lists no key named ${keyName}.`
  } catch {
    return `A key named ${keyName} may exist on Backblaze; delete it there.`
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
  const keyName = `${keyNamePrefix}-${randomBytes(4).toString("hex")}`
  let made: any
  try {
    made = await call(ports, parent, "b2_create_key", {
      accountId: parent.accountId,
      keyName,
      capabilities: syncCapabilities,
      bucketIds: [buckets[0].bucketId],
    })
  } catch (error: any) {
    throw new Error(
      `${error.message} ${await removeUnanswered(ports, parent, keyName)}`,
    )
  }
  const key = { id: made.applicationKeyId, key: made.applicationKey }
  logger.info(`Created the key ${ending(key.id)}, named ${keyName}.`)
  try {
    const account = await authorize(ports, key)
    if (!account || !isNarrow(account, bucket)) {
      throw new Error(
        `The key ${ending(key.id)} is not limited as expected: ${describe(account)}`,
      )
    }
    await trial(ports, key, account, parent)
    save(ports, vault, key)
  } catch (error: any) {
    // A key 1Password may hold stays: a deploy may already apply it.
    if (error instanceof Kept) throw error
    try {
      await call(ports, parent, "b2_delete_key", { applicationKeyId: key.id })
    } catch {
      throw new Error(
        `${error.message} The key ${ending(key.id)}, named ${keyName}, could not be confirmed deleted; delete it on Backblaze.`,
      )
    }
    logger.info(
      `Deleted the key ${ending(key.id)} again. The NAS is unchanged.`,
    )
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
  const vars = parse(
    fs.readFileSync(path.join(deployDir, "vars", "cloudsync.yml"), "utf8"),
  )
  // The one bucket the key may reach, so every task has to upload there.
  const bucket: string = vars.truenas_cloudsync_bucket
  const elsewhere = syncBuckets(
    vars,
    await readOptional(configurationApi, "truenas/b2-bucket"),
  ).filter((other) => other !== bucket)
  if (elsewhere.length > 0) {
    throw new Error(
      `Nothing changed: a deploy would upload to ${[...new Set(elsewhere)].join(", ")}, and the new key reaches ${bucket} only. Check truenas/b2-bucket and vars/cloudsync.yml.`,
    )
  }
  const id = await readOptional(configurationApi, "truenas/b2-key-id")
  const secret = await readOptional(configurationApi, "truenas/b2-key")
  const stored = id && secret ? { id, key: secret } : undefined
  const storedAccount = stored ? await authorize(ports, stored) : undefined

  const nas = await nasAccess(ports, configurationApi, username, ip)
  const before = await nas.read()
  logger.info(
    `The NAS credential "${credentialName}" uses the key ${ending(before.keyId)}.`,
  )
  const using = before.tasks.filter(([, used]) => used === credentialName)
  const wrong = [
    ...using
      .filter(([, , to]) => to !== bucket)
      .map(([task, , to]) => `"${task}" uploads to ${to}`),
    ...vars.truenas_cloudsync_tasks
      .filter((task: any) => using.every(([name]) => name !== task.description))
      .map(
        (task: any) =>
          `"${task.description}" does not use "${credentialName}" there`,
      ),
  ]
  if (wrong.length > 0) {
    throw new Error(
      `Nothing changed: the NAS's tasks are not as the new key needs them: ${wrong.join("; ")}.`,
    )
  }

  let key: Key
  if (stored && storedAccount && isNarrow(storedAccount, bucket)) {
    const proven =
      (await readOptional(configurationApi, "truenas/b2-key-trial-id")) ===
      stored.id
    if (!proven) {
      const parent = await parentAccount(ports, storedAccount)
      await trial(ports, stored, storedAccount, parent)
      save(ports, vault, stored)
    }
    logger.info(
      `1Password holds the narrow key ${ending(stored.id)}, which passed the trial; applying it.`,
    )
    key = stored
  } else {
    const parent = await parentAccount(ports, storedAccount)
    key = await createKey(ports, parent, bucket, vault)
  }

  await nas.apply(key)
  if ((await nas.read()).keyId !== key.id) {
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
