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
 * else. Andrew runs it. It ends with REMOVED, or stops with the reason; running it
 * again finishes the rest.
 */

const adminItem = "backblaze-master-key"
const bucket = "smith-simms-family-truenas"
const folders = ["counted/gaming-pc-trial", "counted/failed-attempt-trial"]
const keyName = "smith-simms-truenas-counted-2cb8798c"
const itemTitles = [
  "truenas-counted-backups",
  `truenas-counted-backups request ${keyName}`,
]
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
  nas: (args: string[], env: Record<string, string>) => number | null
}

const ports: RemovePorts = {
  fetch: realPorts.fetch,
  run: realPorts.run,
  nas: (args, env) =>
    spawnSync("ssh", args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "inherit", "inherit"],
    }).status,
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  remove: RemovePorts = ports,
): Promise<void> => {
  const vault = process.env.OP_VAULT
  if (!vault) throw new Error("Set OP_VAULT to the vault of the truenas item.")
  const op = (what: string, args: string[]) =>
    must(remove.run, what, "op", args)
  const withPorts = { ...realPorts, ...remove }

  // Everything that is only read comes first, so a refusal changes nothing.
  const { fields } = parsed(
    "1Password",
    op(`Reading the item ${adminItem}`, [
      "item",
      "get",
      adminItem,
      "--format",
      "json",
      "--cache=false",
    ]),
  )
  const field = (label: string): string => {
    const value = fields.find((f: any) => f.label === label)?.value
    if (!value)
      throw new Error(`Nothing changed: ${adminItem} has no ${label}.`)
    return value
  }
  const admin = await authorize(withPorts, {
    id: field("key-id"),
    key: field("password"),
  })
  if (!admin) throw new Error("Nothing changed: Backblaze refuses that key.")
  const { buckets } = await call(withPorts, admin, "b2_list_buckets", {
    accountId: admin.accountId,
    bucketName: bucket,
  })
  if (buckets.length !== 1) throw new Error(`Nothing changed: no ${bucket}.`)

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

  await removeFiles(withPorts, admin, buckets[0].bucketId)
  await removeKey(withPorts, admin)

  const items: { id: string; title: string }[] = parsed(
    "1Password",
    op("Listing the vault", [
      "item",
      "list",
      "--vault",
      vault,
      "--format",
      "json",
    ]),
  )
  for (const item of items.filter((i) => itemTitles.includes(i.title))) {
    // Archived, so that 1Password can still give it back.
    op(`Archiving ${item.title}`, [
      "item",
      "delete",
      item.id,
      "--vault",
      vault,
      "--archive",
    ])
    logger.info(`Archived the 1Password item ${item.title}.`)
  }
  logger.info("REMOVED: the counted backup trial has left nothing behind.")
}

/** Every version under the trial's two folders, unfinished uploads included. */
const removeFiles = async (
  withPorts: typeof realPorts,
  admin: Account,
  bucketId: string,
): Promise<void> => {
  for (const folder of folders) {
    const page = () =>
      call(withPorts, admin, "b2_list_file_versions", {
        bucketId,
        prefix: `${folder}/`,
        maxFileCount: 1000,
      })
    let removed = 0
    // The trial wrote a few files; a folder that never empties is not its own.
    for (let round = 0; round < 20; round++) {
      const { files } = await page()
      if (files.length === 0) break
      for (const { action, fileId, fileName } of files) {
        await (action === "start"
          ? call(withPorts, admin, "b2_cancel_large_file", { fileId })
          : call(withPorts, admin, "b2_delete_file_version", {
              fileId,
              fileName,
            }))
        removed++
      }
    }
    if ((await page()).files.length > 0) {
      throw new Error(`${folder}/ still holds files.`)
    }
    logger.info(`Deleted ${removed} file version(s) under ${folder}/.`)
  }
}

const removeKey = async (
  withPorts: typeof realPorts,
  admin: Account,
): Promise<void> => {
  let next: string | undefined
  do {
    const page = await call(withPorts, admin, "b2_list_keys", {
      accountId: admin.accountId,
      maxKeyCount: 1000,
      ...(next && { startApplicationKeyId: next }),
    })
    const found = page.keys.find((k: any) => k.keyName === keyName)
    if (found) {
      await call(withPorts, admin, "b2_delete_key", {
        applicationKeyId: found.applicationKeyId,
      })
      logger.info(`Deleted the Backblaze key ${keyName}.`)
      return
    }
    next = page.nextApplicationKeyId ?? undefined
  } while (next)
  logger.info(`Backblaze lists no key ${keyName}.`)
}

export default run
export type { RemovePorts }
