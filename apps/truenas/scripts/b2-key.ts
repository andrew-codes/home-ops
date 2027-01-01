import { runPlaybook } from "@ha/ansible"
import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost, withHostKeyPin } from "@ha/ssh-public-keys"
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
 * key that passed the trial. It writes only the item that B2_ITEM_ID names, at
 * the version B2_ITEM_VERSION or one its own write made. A new key is deleted again when a step before the
 * save fails. Once 1Password may hold it, or a request about it got no answer,
 * the error names it instead. No key is printed or put on a command line, and
 * nothing the NAS or Backblaze answered is printed unless it is a key ID ending.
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
def tasks(method):
    return [[t["description"], t["path"], t["credentials"]["id"], t["attributes"].get("bucket")]
            for t in call(method)]
print(json.dumps({"keyId": credential["provider"]["account"], "credential": credential["id"],
                  "syncs": tasks("cloudsync.query"), "backups": tasks("cloud_backup.query")}))'`
// For reading and writing alike: the signed-for login alone, and no
// configuration that could add another. The saved host key is pinned ahead of
// these, by runPlaybook for the write.
const sshOptions = [
  "-F",
  "none",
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
  /** Where the account's S3 clients connect. */
  s3ApiUrl?: string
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

// An account ID, which the master key goes by, or an application key's ID.
const isKeyId = (value: unknown): value is string =>
  typeof value === "string" && /^([0-9a-f]{12}|[0-9a-f]{25})$/.test(value)

/**
 * A key id is not a secret, but its ending is enough to tell keys apart. A field
 * that holds anything else could hold a key, so none of it is shown.
 */
const ending = (id: unknown): string =>
  isKeyId(id) ? `...${id.slice(-4)}` : "(not a key ID)"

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

// Sent again when no answer comes, since a second one changes nothing. Any other
// request may have taken effect.
const readOnlyCalls = [
  "b2_authorize_account",
  "b2_list_buckets",
  "b2_list_file_versions",
  "b2_list_keys",
]

const b2 = async (
  ports: Ports,
  url: string,
  authorization: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: any }> => {
  const unreached = (error: any) =>
    // Never its message, which can quote a header.
    new Error(
      `Backblaze could not be reached (${error?.cause?.code ?? error?.name}).`,
    )
  const send = () =>
    ports.fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: authorization,
        // A connection of its own: rclone and op block the process, so a kept
        // one that Backblaze closed meanwhile can be used again and fail.
        Connection: "close",
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
      redirect: "manual",
    })
  let response: Response
  try {
    response = await send().catch((error) => {
      if (!readOnlyCalls.includes(url.slice(url.lastIndexOf("/") + 1))) {
        throw error
      }
      return send()
    })
  } catch (error) {
    throw unreached(error)
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    throw unreached(error)
  }
  // A parse error would quote the answer, which holds a token.
  return { status: response.status, body: parsed("Backblaze", text) }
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
  const { apiUrl, s3ApiUrl, allowed } = response.body.apiInfo.storageApi
  if (!backblazeAddress.test(apiUrl)) {
    throw new Error("Backblaze named an address that is not its own.")
  }
  return {
    accountId: response.body.accountId,
    apiUrl,
    s3ApiUrl,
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

type NasTask = [
  description: string,
  path: string,
  credential: number,
  bucket: string | null,
]

type NasState = {
  keyId: string
  credential: number
  syncs: NasTask[]
  backups: NasTask[]
}

/**
 * Andrew's key alone for the NAS, after a signing request made 1Password show its
 * approval prompt. Without a signed request ssh never starts. `login` hands `use`
 * the file that names the key; ssh then needs `env`.
 */
const nasLogin = async (
  ports: Pick<Ports, "run">,
  configurationApi: ConfigurationApi<Configuration>,
  target: string,
  address?: string,
) => {
  const host = await savedHost(configurationApi, "truenas", address)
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
      { input: `${target}: log in to the NAS\n`, env },
    ),
  )
  return { host, socket, env, login }
}

/**
 * The NAS over SSH, signed in as nasLogin does. `read` says which key the
 * credential holds and what each task uploads to; `apply` writes the credential.
 */
const nasAccess = async (
  ports: Ports,
  configurationApi: ConfigurationApi<Configuration>,
  user: string,
  address: string,
) => {
  const { host, socket, env, login } = await nasLogin(
    ports,
    configurationApi,
    "truenas:b2-key-switch",
    address,
  )
  return {
    read: (): Promise<NasState> =>
      login((file) =>
        withHostKeyPin(
          [host],
          async ({ sshArgs }) =>
            parsed(
              "The NAS",
              must(
                ports.run,
                "Reading the NAS's credential and tasks",
                "ssh",
                [
                  ...sshArgs,
                  ...sshOptions,
                  "-i",
                  file,
                  `${user}@${host.address}`,
                  nasStateCommand,
                ],
                { env },
              ),
            ),
          // The read's own sign-in is pinned, so no question goes before it.
          { user, skip: true },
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
      throw new Error(
        "After the sync the folder does not hold the changed and the touched file alone",
      )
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

// What op says can quote the item it was sent, escaped or cut where no search for
// its values finds them, so only which of these it says is repeated.
const opReasons: [RegExp, string][] = [
  [
    /authorization (prompt|timeout)|prompt dismissed/i,
    "its approval prompt was dismissed or timed out",
  ],
  [/not signed in|no accounts? (configured|found)/i, "it is not signed in"],
  [/permission|forbidden|not allowed/i, "the edit is not permitted"],
  [/doesn't work with Connect/i, "it is set to use 1Password Connect"],
  [/isn't an? (item|vault)/i, "it found no such item or vault"],
  [/conflict/i, "the item changed at the same time"],
  [/dial tcp|no such host|network/i, "it could not reach 1Password"],
]

const opReason = (stderr: string): string => {
  if (!stderr.trim()) return ""
  const known = opReasons.find(([pattern]) => pattern.test(stderr))
  return known
    ? ` op's reason: ${known[1]}.`
    : " op gave another reason, which is not shown because it can quote the item."
}

type Field = [label: string, value: string, type: string]

/** The truenas item as last seen: a write goes to this item at this version. */
type Item = { vault: string; id: string | undefined; version: number }

// What the deploy and the switch itself read back from the item after a write.
const keptFields = ["ip", "username", "health-dir"]

/** Names the kept fields that are not there once with a value. */
const faultyFields = (fields: any[]): string[] =>
  keptFields.flatMap((label) => {
    const found = fields.filter((f) => f.label === label)
    if (found.length === 0) return [`${label} is missing`]
    if (found.length > 1) return [`${label} is there more than once`]
    return String(found[0].value ?? "").trim() ? [] : [`${label} is blank`]
  })

/**
 * The one way the truenas item is read: uncached, and only when it is still the
 * item inspected, at the version inspected or confirmed since.
 */
const readItem = (ports: Ports, seen: Item): any => {
  const stop = (why: string) =>
    new Error(`The truenas item was refused: ${why}`)
  if (!seen.id || !Number.isInteger(seen.version)) {
    throw stop(
      "set B2_ITEM_ID and B2_ITEM_VERSION to its ID and version as you last inspected it.",
    )
  }
  const item = parsed(
    "1Password",
    must(ports.run, "Reading the truenas item", "op", [
      "item",
      "get",
      "truenas",
      "--vault",
      seen.vault,
      "--format",
      "json",
      "--cache=false",
    ]),
  )
  if (item.id !== seen.id) throw stop("it is not the item inspected.")
  if (item.version !== seen.version) {
    throw stop(
      `it is at version ${Number(item.version)}, not ${seen.version}. Find out what changed it before running this again.`,
    )
  }
  const faults = faultyFields(item.fields)
  if (faults.length > 0) throw stop(`${faults.join(", ")}.`)
  return item
}

/** A field's value, or undefined when it is not there or blank. */
const fieldOf = (item: any, label: string): string | undefined => {
  const found = item.fields.filter((f: any) => f.label === label)
  if (found.length > 1) {
    throw new Error(`The truenas item has more than one field ${label}.`)
  }
  return found[0]?.value || undefined
}

/**
 * Every field as identity and content, in an order of their own. A field this
 * run adds has no identity yet: 1Password may give it another.
 */
const shapes = (fields: any[], added: Set<string>): string =>
  JSON.stringify(
    fields
      .map((f) =>
        JSON.stringify([
          added.has(f.label) ? null : f.id,
          f.label,
          f.type,
          f.section?.id,
          f.value,
        ]),
      )
      .sort(),
  )

/**
 * Sets fields of the truenas item and reads it back. The item goes to `op` and
 * back on standard input and output, so no value is in an argument or a file.
 *
 * `op` replaces the whole item with what it is sent, which can drop a passkey
 * or undo another's edit, so what it is sent starts from a read just checked.
 * `confirmed` only when the item reads back as written, one version on.
 */
const writeItem = (ports: Ports, seen: Item, fields: Field[]) => {
  const item = readItem(ports, seen)
  const added = new Set<string>()
  for (const [label, value, type] of fields) {
    fieldOf(item, label)
    const found = item.fields.find((f: any) => f.label === label)
    if (found) found.value = value
    else {
      item.fields.push({ id: label, label, type, value })
      added.add(label)
    }
  }

  // Through cat, so that op reads a pipe: Node gives a child a socket as
  // standard input, which op has been seen to leave unread.
  const edit = ports.run(
    "sh",
    ["-c", 'cat | op item edit "$1" --vault "$2"', "sh", item.id, seen.vault],
    { input: JSON.stringify(item) },
  )
  let confirmed = false
  try {
    const after = readItem(ports, { ...seen, version: seen.version + 1 })
    confirmed = shapes(after.fields, added) === shapes(item.fields, added)
  } catch {
    // Unread is unconfirmed.
  }
  if (confirmed) seen.version++
  return { confirmed, status: edit.status, reason: opReason(edit.stderr) }
}

/**
 * Shows, before there is a key to lose, that the item takes a write as this run
 * makes it. It writes the new key's name, a value the item does not hold yet: an
 * item sent back unchanged reads back the same when op writes nothing.
 *
 * The line before the edit names the write: the edit sends the whole item, so
 * one that lands late undoes later changes, and a run interrupted during it has
 * to say which one it left behind.
 */
const proveWrite = (ports: Ports, item: Item, keyName: string): void => {
  logger.info(
    `Writing the name ${keyName} to the truenas item, before the key is made.`,
  )
  const test = writeItem(ports, item, [["b2-key-new-name", keyName, "STRING"]])
  if (test.status !== 0 || !test.confirmed) {
    throw new Error(
      `No key was created and the NAS is unchanged: 1Password did not confirm the test write of the name ${keyName} to the truenas item (op exited ${test.status}), and may still make it. Do not run this again until this has been reconciled: report this message.${test.reason}`,
    )
  }
}

/**
 * Writes a key that passed the trial into the truenas item. From the edit on,
 * 1Password may hold the key: an edit can be committed after op gave up on it, so
 * neither its failure nor an old value read back shows that it never will be.
 * Only the item read back as written confirms it, whatever op's status, and
 * anything else is reported as Kept, to be held until reconciled: a key deleted
 * on one read could still arrive in 1Password.
 */
const save = (
  ports: Ports,
  item: Item,
  key: Key,
  // Known for a key this run made, not for one 1Password already held.
  keyName?: string,
): void => {
  const unconfirmed = (reason: string) =>
    new Kept(
      `The NAS is unchanged. 1Password did not confirm the write of the key ${ending(key.id)}, ${keyName ? `named ${keyName}, ` : ""}and may still make it. Keep that key on Backblaze, even while the truenas item does not name it, and do not run this again until the write has been reconciled: report this message. The item's history has the earlier values.${reason}`,
    )
  logger.info(
    `Writing the key ${ending(key.id)}${keyName ? `, named ${keyName},` : ""} to the truenas item.`,
  )
  const written = writeItem(ports, item, [
    ["b2-key-id", key.id, "STRING"],
    ["b2-key", key.key, "CONCEALED"],
    ["b2-key-trial-id", key.id, "STRING"],
  ])
  if (!written.confirmed) throw unconfirmed(written.reason)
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
        return `The key ${ending(made.applicationKeyId)} was made all the same and is deleted again. The NAS is unchanged.`
      }
      start = page.nextApplicationKeyId ?? undefined
    } while (start)
    return `The NAS is unchanged. Backblaze lists no key named ${keyName}, but may still make it. Do not run this again until the request has been reconciled: report this message, and delete a key of that name if one appears.`
  } catch {
    return `The NAS is unchanged. A key named ${keyName} may exist on Backblaze, or may still be made. Do not run this again until the request has been reconciled: report this message, and delete a key of that name if one appears.`
  }
}

/** A new key for the syncs, proved and saved, or deleted again. */
const createKey = async (
  ports: Ports,
  parent: Account,
  bucket: string,
  item: Item,
): Promise<Key> => {
  const { buckets } = await call(ports, parent, "b2_list_buckets", {
    accountId: parent.accountId,
    bucketName: bucket,
  })
  if (buckets.length !== 1) throw new Error(`No bucket ${bucket}`)
  const keyName = `${keyNamePrefix}-${randomBytes(4).toString("hex")}`
  proveWrite(ports, item, keyName)
  let key: Key
  // Before the request: a run interrupted while it is in flight has already said
  // which name to look for.
  logger.info(`Creating a key named ${keyName}.`)
  try {
    const made = await call(ports, parent, "b2_create_key", {
      accountId: parent.accountId,
      keyName,
      capabilities: syncCapabilities,
      bucketIds: [buckets[0].bucketId],
    })
    if (!isKeyId(made.applicationKeyId) || !made.applicationKey) {
      throw new Error("Backblaze's answer to b2_create_key is not complete.")
    }
    key = { id: made.applicationKeyId, key: made.applicationKey }
  } catch (error: any) {
    throw new Error(
      `${error.message} ${await removeUnanswered(ports, parent, keyName)}`,
    )
  }
  logger.info(`Created the key ${ending(key.id)}, named ${keyName}.`)
  try {
    const account = await authorize(ports, key)
    if (!account || !isNarrow(account, bucket)) {
      throw new Error(
        `The key ${ending(key.id)} is ${account ? "not limited as expected" : "refused by Backblaze"}.`,
      )
    }
    await trial(ports, key, account, parent)
    save(ports, item, key, keyName)
  } catch (error: any) {
    // A key 1Password may hold stays: a deploy may already apply it.
    if (error instanceof Kept) throw error
    try {
      await call(ports, parent, "b2_delete_key", { applicationKeyId: key.id })
    } catch {
      throw new Error(
        `${error.message} The NAS is unchanged. The key ${ending(key.id)}, named ${keyName}, could not be confirmed deleted; delete it on Backblaze.`,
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
  const item: Item = {
    vault,
    id: process.env.B2_ITEM_ID,
    version: Number(process.env.B2_ITEM_VERSION),
  }
  // Before anything is created: the trial needs it.
  must(ports.run, "Nothing changed: finding rclone", "rclone", ["version"])

  // Everything the run takes from the item comes from this checked read.
  const inspected = readItem(ports, item)
  const ip = fieldOf(inspected, "ip")!
  const username = fieldOf(inspected, "username")!
  const vars = parse(
    fs.readFileSync(path.join(deployDir, "vars", "cloudsync.yml"), "utf8"),
  )
  // The one bucket the key may reach, so every task has to upload there.
  const bucket: string = vars.truenas_cloudsync_bucket
  const elsewhere = syncBuckets(vars, fieldOf(inspected, "b2-bucket")).filter(
    (other) => other !== bucket,
  )
  if (elsewhere.length > 0) {
    throw new Error(
      `Nothing changed: truenas/b2-bucket or a task in vars/cloudsync.yml names another bucket than ${bucket}, the only one the new key reaches.`,
    )
  }
  const id = fieldOf(inspected, "b2-key-id")
  const secret = fieldOf(inspected, "b2-key")
  const stored = id && secret ? { id, key: secret } : undefined
  const storedAccount = stored ? await authorize(ports, stored) : undefined

  const nas = await nasAccess(ports, configurationApi, username, ip)
  const before = await nas.read()
  logger.info(
    `The NAS credential "${credentialName}" uses the key ${ending(before.keyId)}.`,
  )
  const used = ([, , credential]: NasTask) => credential === before.credential
  const wrong: string[] = vars.truenas_cloudsync_tasks
    .filter(
      (task: any) =>
        before.syncs.filter(
          (sync) =>
            used(sync) &&
            sync[0] === task.description &&
            sync[1] === task.path &&
            sync[3] === bucket,
        ).length !== 1,
    )
    .map(
      (task: any) =>
        `"${task.description}" is not one cloud sync task there with that path, "${credentialName}" and the bucket`,
    )
  // Whatever else uses the credential has to stay within the key's bucket.
  if (
    [...before.syncs, ...before.backups].some(
      (task) => used(task) && task[3] !== bucket,
    )
  ) {
    wrong.push(`a task uses "${credentialName}" for another bucket`)
  }
  if (wrong.length > 0) {
    throw new Error(
      `Nothing changed: the NAS's tasks are not as the new key needs them: ${wrong.join("; ")}.`,
    )
  }

  let key: Key
  if (stored && storedAccount && isNarrow(storedAccount, bucket)) {
    if (fieldOf(inspected, "b2-key-trial-id") !== stored.id) {
      const parent = await parentAccount(ports, storedAccount)
      await trial(ports, stored, storedAccount, parent)
      save(ports, item, stored)
    }
    logger.info(
      `1Password holds the narrow key ${ending(stored.id)}, which passed the trial; applying it.`,
    )
    key = stored
  } else {
    const parent = await parentAccount(ports, storedAccount)
    key = await createKey(ports, parent, bucket, item)
  }

  // The one check every way to the NAS passes. It locks nothing: a write can
  // still land after it.
  try {
    const current = readItem(ports, item)
    if (
      fieldOf(current, "b2-key-id") !== key.id ||
      fieldOf(current, "b2-key") !== key.key
    ) {
      throw new Error("The truenas item does not hold the pair to be applied.")
    }
  } catch (error: any) {
    throw new Error(
      `The NAS was not changed. Keep the key ${ending(key.id)} on Backblaze and report this. ${error.message}`,
    )
  }
  // From the write on, a lost connection leaves the NAS either way, so nothing
  // here is tried again. Neither error carries what the play or ssh printed: the
  // message is what gets shared.
  const unconfirmed = `The last 1Password check showed this key, ${ending(key.id)}. This run cannot confirm that the NAS uses it. Keep every key and do not run the switch again.`
  let applied: string
  try {
    await nas.apply(key)
    applied = (await nas.read()).keyId
  } catch {
    throw new Error(unconfirmed)
  }
  if (applied !== key.id) {
    throw new Error(`The NAS did not report the expected key. ${unconfirmed}`)
  }
  logger.info(
    `Done. The NAS credential "${credentialName}" uses the key ${ending(key.id)}. No old key was revoked.`,
  )
}

export default run
export {
  authorize,
  call,
  ending,
  must,
  nasLogin,
  parsed,
  realPorts,
  sshOptions,
}
export type { Account, Key, Ports, Run }
