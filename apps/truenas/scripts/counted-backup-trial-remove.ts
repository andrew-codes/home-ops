import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { withHostKeyPin } from "@ha/ssh-public-keys"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

import {
  authorize,
  call,
  must,
  nasLogin,
  parsed,
  realPorts,
  sshOptions,
  type Account,
  type Run,
} from "./b2-key"

/**
 * nx run truenas:counted-backup-trial-remove: removes what the counted backup trial
 * of 1 January 2027 left on the NAS, in Backblaze and in 1Password, and nothing
 * else. Andrew runs it. It deletes only what it can tell is the trial's, reads
 * back that it is gone and ends with REMOVED, or stops with the reason; running it
 * again finishes the rest.
 */

const adminItem = "backblaze-master-key"
const bucket = "smith-simms-family-truenas"
const folders = ["counted/gaming-pc-trial", "counted/failed-attempt-trial"]
// The vault the trial saved its items in, and the key it printed when it did.
const vault = "home-ops"
const keyName = "smith-simms-truenas-counted-2cb8798c"
const keyEnding = "0016"
const itemTitle = "truenas-counted-backups"
const requestTitle = `${itemTitle} request ${keyName}`
// What restic writes into a repository, and the day the trial ran.
const resticFile =
  /^(config|data\/[0-9a-f]{2}\/[0-9a-f]{64}|(index|keys|locks|snapshots)\/[0-9a-f]{64})$/
const trialDay = Date.UTC(2027, 0, 1)
const mostBytes = 10_000_000
const script = path.join(
  __dirname,
  "..",
  "src",
  "deploy",
  "files",
  "counted-backup-trial-remove.py",
)

type RemovePorts = {
  fetch: typeof fetch
  run: Run
  /** ssh to the NAS; what it prints shows as it comes. */
  nas: (
    args: string[],
    input: string,
    env: Record<string, string>,
  ) => number | null
}

const ports: RemovePorts = {
  fetch: realPorts.fetch,
  run: realPorts.run,
  nas: (args, input, env) =>
    spawnSync("ssh", args, {
      input,
      env: { ...process.env, ...env },
      stdio: ["pipe", "inherit", "inherit"],
    }).status,
}

type Item = { id: string; title: string }
type Version = {
  action: string
  fileId: string
  fileName: string
  contentLength: number
  uploadTimestamp: number
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  remove: RemovePorts = ports,
): Promise<void> => {
  if (process.env.OP_VAULT !== vault) {
    throw new Error(`Nothing changed: set OP_VAULT=${vault}.`)
  }
  const op = (what: string, args: string[]) =>
    must(remove.run, what, "op", args)
  const item = (what: string, id: string, more: string[] = []) =>
    parsed(
      "1Password",
      op(what, [
        "item",
        "get",
        id,
        ...more,
        "--format",
        "json",
        "--cache=false",
      ]),
    )
  const fieldOf = (found: any, title: string, label: string): string => {
    const value = found.fields.find((f: any) => f.label === label)?.value
    if (!value) throw new Error(`Nothing changed: ${title} has no ${label}.`)
    return value
  }
  const trialItems = (): Item[] =>
    parsed(
      "1Password",
      op("Listing the vault", [
        "item",
        "list",
        "--vault",
        vault,
        "--format",
        "json",
      ]),
    ).filter((i: Item) => [itemTitle, requestTitle].includes(i.title))
  const withPorts = { ...realPorts, ...remove }

  // Everything that is only read comes first, so a refusal changes nothing.
  const adminFields = item(`Reading the item ${adminItem}`, adminItem)
  const admin = await authorize(withPorts, {
    id: fieldOf(adminFields, adminItem, "key-id"),
    key: fieldOf(adminFields, adminItem, "password"),
  })
  if (!admin) throw new Error("Nothing changed: Backblaze refuses that key.")
  const readBucket = async (): Promise<any> => {
    const { buckets } = await call(withPorts, admin, "b2_list_buckets", {
      accountId: admin.accountId,
      bucketName: bucket,
    })
    if (buckets.length !== 1) throw new Error(`Nothing changed: no ${bucket}.`)
    return buckets[0]
  }
  const { bucketId, lifecycleRules } = await readBucket()

  const items = trialItems()
  for (const title of [itemTitle, requestTitle]) {
    if (items.filter((i) => i.title === title).length > 1) {
      throw new Error(`Nothing changed: ${vault} holds two items ${title}.`)
    }
  }
  const saved = items.find((i) => i.title === itemTitle)
  const keyId = saved
    ? fieldOf(
        item(`Reading ${itemTitle}`, saved.id, ["--vault", vault]),
        itemTitle,
        "s3-key-id",
      )
    : ""
  if (saved && !keyId.endsWith(keyEnding)) {
    throw new Error(
      `Nothing changed: ${itemTitle} holds another key than ...${keyEnding}.`,
    )
  }

  const trialKeys = () => keysLike(withPorts, admin, keyId)
  const keys = await trialKeys()
  const isTrialKey = (key: any): boolean =>
    key.applicationKeyId === keyId &&
    key.keyName === keyName &&
    key.namePrefix === "counted/" &&
    key.bucketIds?.length === 1 &&
    key.bucketIds[0] === bucketId
  if (keys.length > 1 || !keys.every(isTrialKey)) {
    throw new Error(
      `Nothing changed: Backblaze holds a key named ${keyName} that ${itemTitle} does not show to be the trial's.`,
    )
  }

  const versions = async (folder: string): Promise<Version[]> => {
    const { files, nextFileName } = await call(
      withPorts,
      admin,
      "b2_list_file_versions",
      { bucketId, prefix: `${folder}/`, maxFileCount: 1000 },
    )
    if (nextFileName) {
      throw new Error(`Nothing changed: ${folder}/ holds more than the trial.`)
    }
    return files
  }
  const doomed: Version[] = []
  for (const folder of folders) {
    const found = await versions(folder)
    // The trial never uploaded the dataset, so only the failed night has files.
    const foreign = found.find(
      (f) =>
        folder === folders[0] ||
        !["upload", "hide"].includes(f.action) ||
        !resticFile.test(f.fileName.slice(folder.length + 1)) ||
        f.uploadTimestamp < trialDay ||
        f.uploadTimestamp >= trialDay + 86_400_000,
    )
    if (foreign) {
      throw new Error(
        `Nothing changed: ${foreign.fileName} is not a file the trial wrote.`,
      )
    }
    doomed.push(...found)
  }
  if (doomed.reduce((sum, f) => sum + f.contentLength, 0) > mostBytes) {
    throw new Error(
      "Nothing changed: the trial's folders hold more than it wrote.",
    )
  }

  const user = await configurationApi.get("truenas/username")
  const { host, env, login } = await nasLogin(
    remove,
    configurationApi,
    "truenas:counted-backup-trial-remove",
  )
  const source = fs.readFileSync(script).toString("base64")
  const status = await login((file) =>
    withHostKeyPin(
      [host],
      async ({ ownConnectionArgs }) =>
        remove.nas(
          [
            ...ownConnectionArgs,
            ...sshOptions,
            "-i",
            file,
            `${user}@${host.address}`,
            `python3 -c 'import base64; exec(base64.b64decode("${source}"))'`,
          ],
          // The NAS deletes the credential only when it holds this key.
          JSON.stringify({ keyId }),
          env,
        ),
      { user, skip: true },
    ),
  )
  // The tasks go first: while they exist, they can still write to the bucket.
  if (status !== 0) {
    throw new Error(
      `The NAS part exited ${status}. Backblaze and 1Password were not changed.`,
    )
  }

  for (const { fileId, fileName } of doomed) {
    await call(withPorts, admin, "b2_delete_file_version", { fileId, fileName })
  }
  logger.info(`Deleted ${doomed.length} file version(s) of the trial.`)
  for (const { applicationKeyId } of keys) {
    await call(withPorts, admin, "b2_delete_key", { applicationKeyId })
    logger.info(`Deleted the Backblaze key ${keyName}.`)
  }
  // The item that names the key goes only once Backblaze no longer lists it.
  if ((await trialKeys()).length > 0) {
    throw new Error(`Backblaze still lists the key ${keyName}.`)
  }
  for (const { id, title } of items) {
    // Archived, so that 1Password can still give it back.
    op(`Archiving ${title}`, [
      "item",
      "delete",
      id,
      "--vault",
      vault,
      "--archive",
    ])
    logger.info(`Archived the 1Password item ${title}.`)
  }

  for (const folder of folders) {
    if ((await versions(folder)).length > 0) {
      throw new Error(`${folder}/ still holds files.`)
    }
  }
  if (trialItems().length > 0) {
    throw new Error(`${vault} still lists an item of the trial.`)
  }
  const after = (await readBucket()).lifecycleRules
  if (JSON.stringify(after) !== JSON.stringify(lifecycleRules)) {
    throw new Error(
      `The lifecycle rules of ${bucket} changed while this ran: ${JSON.stringify(after)}`,
    )
  }
  logger.info(
    `Read back: no key ${keyName}, no item of the trial, no file under ${folders.join("/ or ")}/, and the lifecycle rules are as before: ${JSON.stringify(after)}`,
  )
  logger.info("REMOVED: the counted backup trial has left nothing behind.")
}

/** Every key that has the trial's name or the saved key's ID. */
const keysLike = async (
  withPorts: typeof realPorts,
  admin: Account,
  keyId: string,
): Promise<any[]> => {
  const found: any[] = []
  let next: string | undefined
  do {
    const page = await call(withPorts, admin, "b2_list_keys", {
      accountId: admin.accountId,
      maxKeyCount: 1000,
      ...(next && { startApplicationKeyId: next }),
    })
    found.push(
      ...page.keys.filter(
        (k: any) => k.keyName === keyName || k.applicationKeyId === keyId,
      ),
    )
    next = page.nextApplicationKeyId ?? undefined
  } while (next)
  return found
}

export default run
export type { RemovePorts }
