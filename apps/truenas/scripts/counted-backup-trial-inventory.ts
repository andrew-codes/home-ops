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
  ending,
  must,
  nasLogin,
  parsed,
  realPorts,
  sshOptions,
  type Run,
} from "./b2-key"

/**
 * nx run truenas:counted-backup-trial-inventory: lists what the counted backup
 * trial of 1 January 2027 may have left on the NAS, in Backblaze and in 1Password,
 * with what ties each thing to the trial. Andrew runs it, before anything is
 * removed. It only reads, prints no secret and ends with NOTHING WAS CHANGED, or
 * stops with the reason.
 */

const adminItem = "backblaze-master-key"
const bucket = "smith-simms-family-truenas"
// The vault the trial saved its items in, and the key's name it printed.
const vault = "home-ops"
const keyName = "smith-simms-truenas-counted-2cb8798c"
const itemTitle = "truenas-counted-backups"
const itemTitles = [itemTitle, `${itemTitle} request ${keyName}`]
const script = path.join(
  __dirname,
  "..",
  "src",
  "deploy",
  "files",
  "counted-backup-trial-inventory.py",
)

type InventoryPorts = {
  fetch: typeof fetch
  run: Run
  /** ssh to the NAS; returns what it printed. */
  nas: (
    args: string[],
    input: string,
    env: Record<string, string>,
  ) => { status: number | null; stdout: string }
}

const ports: InventoryPorts = {
  fetch: realPorts.fetch,
  run: realPorts.run,
  nas: (args, input, env) => {
    const done = spawnSync("ssh", args, {
      input,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
      maxBuffer: 10_000_000,
    })
    return { status: done.status, stdout: done.stdout ?? "" }
  },
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  read: InventoryPorts = ports,
): Promise<void> => {
  if (process.env.OP_VAULT !== vault) {
    throw new Error(`Set OP_VAULT=${vault}.`)
  }
  const op = (what: string, args: string[]) =>
    parsed(
      "1Password",
      must(read.run, what, "op", [...args, "--format", "json"]),
    )
  const item = (id: string, more: string[] = []) =>
    op(`Reading an item`, ["item", "get", id, ...more, "--cache=false"])
  const withPorts = { ...realPorts, ...read }

  const account = op("Reading the account", ["account", "get"]).id
  const vaultId = op("Reading the vault", ["vault", "get", vault]).id
  const items: any[] = op("Listing the vault", [
    "item",
    "list",
    "--vault",
    vault,
  ]).filter((i: any) => itemTitles.includes(i.title))
  const saved = items.filter((i) => i.title === itemTitle)
  const fields: any[] =
    saved.length === 1 ? item(saved[0].id, ["--vault", vault]).fields : []
  const field = (from: any[], label: string): string =>
    from.find((f: any) => f.label === label)?.value ?? ""
  const keyId = field(fields, "s3-key-id")

  const adminFields = item(adminItem).fields
  const admin = await authorize(withPorts, {
    id: field(adminFields, "key-id"),
    key: field(adminFields, "password"),
  })
  if (!admin) throw new Error("Backblaze refuses the key that reads.")
  const { buckets } = await call(withPorts, admin, "b2_list_buckets", {
    accountId: admin.accountId,
    bucketName: bucket,
  })
  if (buckets.length !== 1) throw new Error(`No bucket ${bucket}.`)
  const { bucketId, lifecycleRules } = buckets[0]

  const keys: any[] = []
  let nextKey: string | undefined
  do {
    const page = await call(withPorts, admin, "b2_list_keys", {
      accountId: admin.accountId,
      maxKeyCount: 1000,
      ...(nextKey && { startApplicationKeyId: nextKey }),
    })
    keys.push(
      ...page.keys.filter(
        (k: any) => k.keyName === keyName || k.applicationKeyId === keyId,
      ),
    )
    nextKey = page.nextApplicationKeyId ?? undefined
  } while (nextKey)

  const files: any[] = []
  let nextFile: Record<string, string> = {}
  do {
    const page = await call(withPorts, admin, "b2_list_file_versions", {
      bucketId,
      prefix: "counted/",
      maxFileCount: 1000,
      ...nextFile,
    })
    files.push(...page.files)
    nextFile = page.nextFileName
      ? { startFileName: page.nextFileName, startFileId: page.nextFileId }
      : {}
  } while (nextFile.startFileName)

  const user = await configurationApi.get("truenas/username")
  const { host, env, login } = await nasLogin(
    read,
    configurationApi,
    "truenas:counted-backup-trial-inventory",
  )
  const source = fs.readFileSync(script).toString("base64")
  const done = await login((file) =>
    withHostKeyPin(
      [host],
      async ({ ownConnectionArgs }) =>
        read.nas(
          [
            ...ownConnectionArgs,
            ...sshOptions,
            "-i",
            file,
            `${user}@${host.address}`,
            `python3 -c 'import base64; exec(base64.b64decode("${source}"))'`,
          ],
          JSON.stringify({
            keyId,
            key: field(fields, "s3-key"),
            password: field(fields, "restic-password"),
          }),
          env,
        ),
      { user, skip: true },
    ),
  )
  if (done.status !== 0) {
    throw new Error(`The NAS part exited ${done.status}.`)
  }
  const nas = parsed("The NAS", done.stdout)
  // The files the trial's restic repository holds, by the name each has in it.
  const held: string[] = nas.repository.files ?? []

  logger.info(
    JSON.stringify(
      {
        onePassword: {
          account,
          vaultId,
          items: items.map((i) => ({
            id: i.id,
            title: i.title,
            version: i.version,
            created: i.created_at,
            updated: i.updated_at,
          })),
          savedKeyId: keyId ? ending(keyId) : null,
        },
        backblaze: {
          lifecycleRules,
          keys: keys.map((k) => ({
            name: k.keyName,
            id: ending(k.applicationKeyId),
            isSavedId: k.applicationKeyId === keyId,
            capabilities: k.capabilities,
            namePrefix: k.namePrefix,
            onlyThisBucket:
              k.bucketIds?.length === 1 && k.bucketIds[0] === bucketId,
          })),
          versions: files.map((f) => ({
            name: f.fileName,
            id: f.fileId,
            action: f.action,
            bytes: f.contentLength,
            uploaded: new Date(f.uploadTimestamp).toISOString(),
            heldByRepository: held.some((h) => f.fileName.endsWith(`/${h}`)),
          })),
        },
        nas,
      },
      null,
      2,
    ),
  )
  logger.info("NOTHING WAS CHANGED.")
}

export default run
export type { InventoryPorts }
