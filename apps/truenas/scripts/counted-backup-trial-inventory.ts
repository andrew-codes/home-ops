import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { withHostKeyPin } from "@ha/ssh-public-keys"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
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
// The vaults of the trial's items and of the master key, and the key's name the
// trial printed.
const vault = "home-ops"
const adminVault = "Private"
const repositoryFolder = "counted/failed-attempt-trial"
// Far more than the trial wrote. A repository listed over it is not opened.
const mostFiles = 200
const mostBytes = 10_000_000
const keyName = "smith-simms-truenas-counted-2cb8798c"
// The names restic gives its files; any other under counted/ is printed.
const resticName =
  /^counted\/[a-z-]+-trial\/(config|(keys|index|snapshots|locks)\/[0-9a-f]{64}|data\/[0-9a-f]{2}\/[0-9a-f]{64})$/
// The NAS script's exit status for the command that failed. Nothing it or ssh
// wrote is shown, since either can quote a secret.
const nasSteps: Record<number, string> = {
  10: "reading the credentials",
  11: "reading the backup tasks",
  12: "reading the cloud syncs",
  13: "reading the cron jobs",
  14: "restic",
}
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
  /** ssh to the NAS; returns what it printed, which is not shown as it is. */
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
      stdio: ["pipe", "pipe", "ignore"],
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
  const withPorts = { ...realPorts, ...read }

  // Every later call names this account and these vaults.
  const account: string = op("Reading the account", ["account", "get"]).id
  const inAccount = (what: string, args: string[]) =>
    op(what, [...args, "--account", account])
  const vaultId = (name: string): string =>
    inAccount(`Reading the vault ${name}`, ["vault", "get", name]).id
  const trialVault = vaultId(vault)
  const masterVault = vaultId(adminVault)
  const item = (id: string, from: string): any[] =>
    inAccount("Reading an item", [
      "item",
      "get",
      id,
      "--vault",
      from,
      "--cache=false",
    ]).fields
  const items: any[] = inAccount("Listing the vault", [
    "item",
    "list",
    "--vault",
    trialVault,
  ]).filter((i: any) => itemTitles.includes(i.title))
  const saved = items.filter((i) => i.title === itemTitle)
  const fields = saved.length === 1 ? item(saved[0].id, trialVault) : []
  const field = (from: any[], label: string): string =>
    from.find((f: any) => f.label === label)?.value ?? ""
  const keyId = field(fields, "s3-key-id")

  const adminFields = item(adminItem, masterVault)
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

  // The repository is opened only with the one key that is shown to be the
  // trial's, and only when it is about as small as the trial left it.
  const isTrialKey = (k: any): boolean =>
    k.applicationKeyId === keyId &&
    k.keyName === keyName &&
    k.namePrefix === "counted/" &&
    k.bucketIds?.length === 1 &&
    k.bucketIds[0] === bucketId
  const repository = files.filter((f) =>
    f.fileName.startsWith(`${repositoryFolder}/`),
  )
  const openRepository =
    keys.length === 1 &&
    isTrialKey(keys[0]) &&
    repository.length <= mostFiles &&
    repository.reduce((sum, f) => sum + f.contentLength, 0) <= mostBytes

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
            openRepository,
          }),
          env,
        ),
      { user, skip: true },
    ),
  )
  if (done.status !== 0) {
    const step = nasSteps[done.status ?? 0]
    throw new Error(
      `The NAS part exited ${done.status}${step ? `: ${step} failed` : ""}.`,
    )
  }
  const nas = parsed("The NAS", done.stdout)
  // A match of names says nothing of who wrote a version: the repository was
  // read as it is now, so only a name's newest upload is compared with it.
  const opened: boolean = nas.repository.opened
  const names = new Set<string>(
    (nas.repository.files ?? []).map((f: string) => `${repositoryFolder}/${f}`),
  )
  // Backblaze lists a name's versions newest first.
  const newest = new Map<string, any>()
  for (const f of files) {
    if (f.action !== "start" && !newest.has(f.fileName)) {
      newest.set(f.fileName, f)
    }
  }
  const currentNameInRepository = (f: any): boolean | null =>
    opened && newest.get(f.fileName) === f && f.action === "upload"
      ? names.has(f.fileName)
      : null

  // Only the end of a long output is kept, so each part is one line, the versions
  // are summed up and what 1Password holds comes last.
  const groups: Record<
    string,
    { versions: number; bytes: number; inRepository: number; not: number }
  > = {}
  for (const f of files) {
    const kind = f.fileName.split("/").slice(1, 3).join("/")
    const group = (groups[`${kind} ${f.action}`] ??= {
      versions: 0,
      bytes: 0,
      inRepository: 0,
      not: 0,
    })
    group.versions++
    group.bytes += f.contentLength
    const current = currentNameInRepository(f)
    if (current === true) group.inRepository++
    if (current === false) group.not++
  }
  const uploads = files.map((f) => f.uploadTimestamp).sort((a, b) => a - b)
  const at = (time?: number) =>
    time === undefined ? null : new Date(time).toISOString()
  const report = {
    // Its names and snapshots are counted: the first run showed them.
    nas: {
      ...nas,
      repository: {
        opened,
        snapshots: nas.repository.snapshots?.length,
        files: nas.repository.files?.length,
      },
    },
    versions: {
      count: files.length,
      // The same versions give the same digest, so a later removal can tell that
      // it is looking at exactly these.
      digest: createHash("sha256")
        .update(
          files
            .map((f) => `${f.fileName}\n${f.fileId}\n${f.action}\n`)
            .sort()
            .join(""),
        )
        .digest("hex"),
      firstUpload: at(uploads[0]),
      lastUpload: at(uploads.at(-1)),
      otherNames: files
        .map((f) => f.fileName)
        .filter((name) => !resticName.test(name))
        .slice(0, 5),
    },
    ...groups,
    lifecycleRules,
    keys: keys.map((k) => ({
      isTrialName: k.keyName === keyName,
      id: ending(k.applicationKeyId),
      isSavedId: k.applicationKeyId === keyId,
      capabilities: k.capabilities.join(" "),
      limitedToCounted: k.namePrefix === "counted/",
      onlyThisBucket: k.bucketIds?.length === 1 && k.bucketIds[0] === bucketId,
    })),
    onePassword: {
      account,
      trialVault,
      masterVault,
      items: items.map((i) => ({
        id: i.id,
        title: i.title,
        version: i.version,
        created: i.created_at,
        updated: i.updated_at,
      })),
      savedKeyId: keyId ? ending(keyId) : null,
    },
  }
  logger.info(
    Object.entries(report)
      .map(([name, value]) => `${name}: ${JSON.stringify(value)}`)
      .join("\n"),
  )
  logger.info("NOTHING WAS CHANGED.")
}

export default run
export type { InventoryPorts }
