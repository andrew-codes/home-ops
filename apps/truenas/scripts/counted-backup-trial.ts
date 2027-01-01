import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { savedHost, withHostKeyPin } from "@ha/ssh-public-keys"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { parse } from "yaml"

import {
  authorize,
  call,
  ending,
  must,
  parsed,
  realPorts,
  type Account,
  type Key,
  type Run,
} from "./b2-key"

/**
 * nx run truenas:counted-backup-trial: tries TrueNAS's restic backup (cloud_backup,
 * keep_last 4) against Backblaze on the gaming-pc dataset, which TrueNAS supports
 * only with Storj. Andrew runs it. It makes, once, a Backblaze key that may delete
 * files but only under counted/ of the bucket, and a restic password, and keeps
 * both in the 1Password item truenas-counted-backups. The trial itself is
 * src/deploy/files/counted-backup-trial.py, run on the NAS over SSH. It ends with
 * TRIAL PASSED, or TRIAL FAILED and the reason.
 */

const itemTitle = "truenas-counted-backups"
const prefix = "counted/"
const trialData = `${prefix}gaming-pc-trial/data/`
// listAllBucketNames: TrueNAS lists the buckets before it uses one.
const capabilities = [
  "deleteFiles",
  "listAllBucketNames",
  "listBuckets",
  "listFiles",
  "readFiles",
  "writeFiles",
]
const script = path.join(
  __dirname,
  "..",
  "src",
  "deploy",
  "files",
  "counted-backup-trial.py",
)
const varsFile = path.join(
  __dirname,
  "..",
  "src",
  "deploy",
  "vars",
  "cloudsync.yml",
)

type TrialPorts = {
  fetch: typeof fetch
  run: Run
  /** ssh to the NAS with its output shown as it comes. */
  nas: (args: string[], input: string) => number | null
}

const ports: TrialPorts = {
  fetch: realPorts.fetch,
  run: realPorts.run,
  nas: (args, input) =>
    spawnSync("ssh", args, { input, stdio: ["pipe", "inherit", "inherit"] })
      .status,
}

type Stored = { key: Key; password: string; account: Account }

const isLimited = (account: Account, bucket: string): boolean =>
  account.capabilities.length === capabilities.length &&
  capabilities.every((c) => account.capabilities.includes(c)) &&
  account.namePrefix === prefix &&
  account.buckets?.length === 1 &&
  account.buckets[0].name === bucket

const signIn = async (
  trial: TrialPorts,
  key: Key,
  what: string,
): Promise<Account> => {
  const account = await authorize({ ...realPorts, ...trial }, key)
  if (!account) throw new Error(`Backblaze refuses ${what}.`)
  return account
}

/** The key and password in 1Password, made and saved first when the item is not there. */
const storedSecrets = async (
  trial: TrialPorts,
  vault: string,
  bucket: string,
): Promise<Stored> => {
  const op = (what: string, args: string[]) =>
    parsed("1Password", must(trial.run, what, "op", args))
  const items: { id: string; title: string }[] = op("Listing the vault", [
    "item",
    "list",
    "--vault",
    vault,
    "--format",
    "json",
  ])
  const found = items.filter((item) => item.title === itemTitle)
  if (found.length > 1) {
    throw new Error(`The vault holds ${found.length} items named ${itemTitle}.`)
  }
  if (found.length === 1) {
    const { fields } = op(`Reading ${itemTitle}`, [
      "item",
      "get",
      found[0].id,
      "--vault",
      vault,
      "--format",
      "json",
      "--cache=false",
    ])
    const field = (label: string): string => {
      const value = fields.find((f: any) => f.label === label)?.value
      if (!value) throw new Error(`${itemTitle} has no ${label}.`)
      return value
    }
    const key = { id: field("s3-key-id"), key: field("s3-key") }
    const account = await signIn(trial, key, `the key in ${itemTitle}`)
    if (!isLimited(account, bucket)) {
      throw new Error(
        `The key ${ending(key.id)} in ${itemTitle} is not limited as the trial needs it. Nothing was changed.`,
      )
    }
    return { key, password: field("restic-password"), account }
  }

  const ref = (name: string): string => {
    const value = process.env[name] ?? ""
    // A key pasted here instead of a reference would end up in op's arguments.
    if (!/^op:\/\/[^/]+\/.+/.test(value)) {
      throw new Error(
        `Nothing changed: set ${name} to a 1Password reference, op://<vault>/<item>/<field>, of a key that can create keys.`,
      )
    }
    return must(trial.run, "Reading the admin key", "op", [
      "read",
      "--no-newline",
      value,
    ])
  }
  const admin = await signIn(
    trial,
    { id: ref("B2_ADMIN_KEY_ID_REF"), key: ref("B2_ADMIN_KEY_REF") },
    "the admin key",
  )
  const withPorts = { ...realPorts, ...trial }
  const { buckets } = await call(withPorts, admin, "b2_list_buckets", {
    accountId: admin.accountId,
    bucketName: bucket,
  })
  if (buckets.length !== 1) throw new Error(`No bucket ${bucket}`)
  const keyName = `smith-simms-truenas-counted-${randomBytes(4).toString("hex")}`
  logger.info(`Creating a key named ${keyName}.`)
  const made = await call(withPorts, admin, "b2_create_key", {
    accountId: admin.accountId,
    keyName,
    capabilities,
    bucketIds: [buckets[0].bucketId],
    namePrefix: prefix,
  })
  const key = { id: made.applicationKeyId, key: made.applicationKey }
  const password = randomBytes(32).toString("base64url")
  // Saved before anything is written with it. Through cat, so that op reads a pipe.
  const saved = trial.run(
    "sh",
    ["-c", 'cat | op item create --vault "$1" -', "sh", vault],
    {
      input: JSON.stringify({
        title: itemTitle,
        category: "SECURE_NOTE",
        fields: [
          ["s3-key-id", "STRING", key.id],
          ["s3-key", "CONCEALED", key.key],
          ["restic-password", "CONCEALED", password],
        ].map(([label, type, value]) => ({ id: label, label, type, value })),
      }),
    },
  )
  if (saved.status !== 0) {
    await call(withPorts, admin, "b2_delete_key", { applicationKeyId: key.id })
    throw new Error(
      `1Password did not save ${itemTitle} (op exited ${saved.status}). The new key ${ending(key.id)} was deleted. Check that the vault holds no item of that name before running this again.`,
    )
  }
  logger.info(
    `Saved the key ${ending(key.id)} and a new restic password in the 1Password item ${itemTitle}.`,
  )
  return { key, password, account: await signIn(trial, key, "the new key") }
}

/** How many of the trial's data packs Backblaze holds as deleted (hidden). */
const deletedPacks = async (
  trial: TrialPorts,
  { account }: Stored,
): Promise<number> => {
  const hidden = new Set<string>()
  let next: { startFileName?: string; startFileId?: string } = {}
  do {
    const page = await call(
      { ...realPorts, ...trial },
      account,
      "b2_list_file_versions",
      {
        bucketId: account.buckets![0].id,
        prefix: trialData,
        maxFileCount: 1000,
        ...next,
      },
    )
    for (const file of page.files) {
      if (file.action === "hide") hidden.add(file.fileName)
    }
    next = page.nextFileName
      ? { startFileName: page.nextFileName, startFileId: page.nextFileId }
      : {}
  } while (next.startFileName)
  return hidden.size
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  trial: TrialPorts = ports,
): Promise<void> => {
  const vault = process.env.OP_VAULT
  if (!vault) throw new Error("Set OP_VAULT to the vault of the truenas item.")
  const bucket: string = parse(
    fs.readFileSync(varsFile, "utf8"),
  ).truenas_cloudsync_bucket
  const truenas = await savedHost(configurationApi, "truenas")
  const user = await configurationApi.get("truenas/username")
  const healthDir = await configurationApi.get("truenas/health-dir")

  // The sign-in to the NAS is tried first, so 1Password asks for the SSH key at
  // once and nothing is made when the NAS cannot be reached.
  await withHostKeyPin(
    [truenas],
    async ({ sshArgs }) => {
      const stored = await storedSecrets(trial, vault, bucket)
      const { s3ApiUrl } = stored.account
      const region = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(
        s3ApiUrl ?? "",
      )?.[1]
      if (!region) throw new Error("Backblaze named no S3 address of its own.")
      const before = await deletedPacks(trial, stored)
      // The script goes as an argument and the secrets on standard input.
      const source = fs.readFileSync(script).toString("base64")
      const status = trial.nas(
        [
          ...sshArgs,
          "-o",
          "ServerAliveInterval=30",
          `${user}@${truenas.address}`,
          `python3 -c 'import base64; exec(base64.b64decode("${source}"))'`,
        ],
        JSON.stringify({
          bucket,
          endpoint: s3ApiUrl,
          region,
          keyId: stored.key.id,
          key: stored.key.key,
          password: stored.password,
          restoreDir: `${healthDir.replace(/\/+$/, "")}/counted-backup-trial`,
        }),
      )
      if (status !== 0) {
        throw new Error(
          `TRIAL FAILED: the run on the NAS exited ${status}. The 3-day version limit stays the method.`,
        )
      }
      const deleted = (await deletedPacks(trial, stored)) - before
      if (deleted < 1) {
        throw new Error(
          "TRIAL FAILED: Backblaze shows no data that prune deleted. The 3-day version limit stays the method.",
        )
      }
      logger.info(
        `Prune: Backblaze shows ${deleted} data pack(s) deleted by this run.`,
      )
      logger.info("TRIAL PASSED")
    },
    { user },
  )
}

export default run
export type { TrialPorts }
