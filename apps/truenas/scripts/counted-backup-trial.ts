import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { withHostKeyPin } from "@ha/ssh-public-keys"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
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
const keyNamePrefix = "smith-simms-truenas-counted-"

type TrialPorts = {
  fetch: typeof fetch
  run: Run
  /** ssh to the NAS. `capture` returns what it printed; else that shows as it comes. */
  nas: (
    args: string[],
    input: string,
    options: { env: Record<string, string>; capture: boolean },
  ) => { status: number | null; stdout: string }
}

const ports: TrialPorts = {
  fetch: realPorts.fetch,
  run: realPorts.run,
  nas: (args, input, { env, capture }) => {
    const done = spawnSync("ssh", args, {
      input,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["pipe", capture ? "pipe" : "inherit", "inherit"],
    })
    return { status: done.status, stdout: done.stdout ?? "" }
  },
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

/** The key and password in the 1Password item, if it is there, checked for its limits. */
const savedSecrets = async (
  trial: TrialPorts,
  vault: string,
  bucket: string,
): Promise<Stored | undefined> => {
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
  if (found.length === 0) return undefined
  if (found.length > 1) {
    throw new Error(`The vault holds ${found.length} items named ${itemTitle}.`)
  }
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
      `The key ${ending(key.id)} in ${itemTitle} is not limited as the trial needs it. Nothing on the NAS was changed.`,
    )
  }
  return { key, password: field("restic-password"), account }
}

/** Makes the key and password and saves them, and takes them back as a later run would. */
const newSecrets = async (
  trial: TrialPorts,
  vault: string,
  bucket: string,
): Promise<Stored> => {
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
  // A key of this name with no item is what an unconfirmed run leaves.
  let next: string | undefined
  do {
    const page = await call(withPorts, admin, "b2_list_keys", {
      accountId: admin.accountId,
      maxKeyCount: 1000,
      ...(next && { startApplicationKeyId: next }),
    })
    const left = page.keys.find((k: any) => k.keyName.startsWith(keyNamePrefix))
    if (left) {
      throw new Error(
        `Nothing changed: Backblaze holds a key named ${left.keyName} and 1Password has no item ${itemTitle}. Reconcile that first: report this message.`,
      )
    }
    next = page.nextApplicationKeyId ?? undefined
  } while (next)
  const keyName = `${keyNamePrefix}${randomBytes(4).toString("hex")}`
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
  // Neither op's exit nor one read shows that a lost request never lands, so
  // the key stays whenever the item does not read back as sent.
  const kept = await savedSecrets(trial, vault, bucket).catch(() => undefined)
  if (
    saved.status !== 0 ||
    kept?.key.id !== key.id ||
    kept.key.key !== key.key ||
    kept.password !== password
  ) {
    throw new Error(
      `1Password did not confirm the item ${itemTitle} (op exited ${saved.status}), and may still save it. Nothing on the NAS was changed. The key ${ending(key.id)}, named ${keyName}, was kept. Do not run this again until it has been reconciled: report this message.`,
    )
  }
  logger.info(
    `Saved the key ${ending(key.id)} and a new restic password in the 1Password item ${itemTitle}.`,
  )
  return kept
}

/** The trial's data packs Backblaze holds as deleted (hidden), each with its stored version. */
const deletedPacks = async (
  trial: TrialPorts,
  { account }: Stored,
): Promise<Map<string, string>> => {
  const files: any[] = []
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
    files.push(...page.files)
    next = page.nextFileName
      ? { startFileName: page.nextFileName, startFileId: page.nextFileId }
      : {}
  } while (next.startFileName)
  const hidden = new Set(
    files.filter((f) => f.action === "hide").map((f) => f.fileName),
  )
  return new Map(
    files
      .filter((f) => f.action === "upload" && hidden.has(f.fileName))
      .map((f) => [f.fileName, f.fileId]),
  )
}

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  trial: TrialPorts = ports,
): Promise<void> => {
  const vault = process.env.OP_VAULT
  if (!vault) throw new Error("Set OP_VAULT to the vault of the truenas item.")
  const user = await configurationApi.get("truenas/username")
  const healthDir = (await configurationApi.get("truenas/health-dir")).replace(
    /\/+$/,
    "",
  )

  // 1Password asks for the SSH key at once, and the preflight signs in to the
  // NAS and only reads, before anything is made.
  const { host, env, login } = await nasLogin(
    trial,
    configurationApi,
    "truenas:counted-backup-trial",
  )
  // The script goes as an argument and the settings on standard input.
  const source = fs.readFileSync(script).toString("base64")
  const nas = (settings: Record<string, unknown>, capture: boolean) =>
    login((file) =>
      withHostKeyPin(
        [host],
        async ({ ownConnectionArgs }) =>
          trial.nas(
            [
              ...ownConnectionArgs,
              ...sshOptions,
              "-o",
              "ServerAliveInterval=30",
              "-i",
              file,
              `${user}@${host.address}`,
              `python3 -c 'import base64; exec(base64.b64decode("${source}"))'`,
            ],
            JSON.stringify(settings),
            { env, capture },
          ),
        // The preflight's own sign-in is pinned, so no question goes before it.
        { user, skip: true },
      ),
    )

  const preflight = await nas({ mode: "preflight" }, true)
  if (preflight.status !== 0) {
    throw new Error(
      `Nothing changed: the preflight on the NAS exited ${preflight.status}. ${preflight.stdout.trim()}`,
    )
  }
  const { bucket, provisioned } = parsed("The NAS", preflight.stdout)
  let stored = await savedSecrets(trial, vault, bucket)
  if (!stored) {
    if (provisioned) {
      throw new Error(
        `Nothing changed: the NAS holds the trial's credential or task and 1Password has no item ${itemTitle}.`,
      )
    }
    stored = await newSecrets(trial, vault, bucket)
  }
  const { s3ApiUrl } = stored.account
  const region = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(
    s3ApiUrl ?? "",
  )?.[1]
  if (!region) throw new Error("Backblaze named no S3 address of its own.")

  const before = await deletedPacks(trial, stored)
  const { status } = await nas(
    {
      bucket,
      endpoint: s3ApiUrl,
      region,
      keyId: stored.key.id,
      key: stored.key.key,
      password: stored.password,
      restoreDir: `${healthDir}/counted-backup-trial`,
      nightSource: `${healthDir}/counted-backup-trial/failed-attempt-source`,
    },
    false,
  )
  const fallback = "The 3-day version limit stays the method."
  // 2: the five backups held and only the failed night did not, so prune is still read.
  if (status !== 0 && status !== 2) {
    throw new Error(
      `TRIAL FAILED: the run on the NAS exited ${status}. ${fallback}`,
    )
  }
  const deleted = [...(await deletedPacks(trial, stored))].filter(
    ([name]) => !before.has(name),
  )
  if (deleted.length < 1) {
    throw new Error(
      `TRIAL FAILED: Backblaze shows no data that prune deleted. ${fallback}`,
    )
  }
  logger.info(
    `Prune: this run hid ${deleted.length} data pack(s). Their bytes stay stored until Backblaze removes them, three days later:\n${deleted.map(([name, id]) => `${name} ${id}`).join("\n")}`,
  )
  if (status === 2) {
    throw new Error(
      `TRIAL FAILED: a partial backup takes the place of a successful one. ${fallback}`,
    )
  }
  logger.info(
    "TRIAL PASSED. That the pruned packs are gone from Backblaze is still to be read, after three days.",
  )
}

export default run
export type { TrialPorts }
