import type { ConfigurationApi } from "@ha/configuration-api"
import type { Configuration } from "@ha/configuration-workspace"
import { logger } from "@ha/logger"
import { withHostKeyPin } from "@ha/ssh-public-keys"
import { spawnSync } from "node:child_process"
import { brotliCompressSync } from "node:zlib"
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
// Of a long terminal output only the last 200 lines and 16,000 characters are
// kept. This leaves room for each line's prefix and for Nx's closing lines.
const mostPrinted = 13_000
// More rows than fit are never packed.
const mostRows = 200
// The names restic gives its files. Any other name is counted, never printed.
const resticName =
  /^(config|(keys|index|snapshots|locks)\/[0-9a-f]{64}|data\/[0-9a-f]{2}\/[0-9a-f]{64})$/
const keyName = "smith-simms-truenas-counted-2cb8798c"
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
    opened &&
    f.fileName.startsWith(`${repositoryFolder}/`) &&
    newest.get(f.fileName) === f &&
    f.action === "upload"
      ? names.has(f.fileName)
      : null

  // One line a section, between a first and a last line that give their number,
  // so that a cut output shows itself. What was not read, or not shown, says so.
  const list = (all: any[] = [], most = 2) => ({
    count: all.length,
    first: all.slice(0, most),
    ...(all.length > most && { unproven: `${all.length - most} not shown` }),
  })
  const notOpened = !opened && { unproven: "the repository was not opened" }
  const syncCredentials = [
    ...new Set(nas.cloudSyncs.map((s: any) => s.credential)),
  ]
  // The failed night's versions under restic's names, those the opened repository
  // names first. A name says nothing of who wrote a version.
  const inFolder = files.filter((f) =>
    f.fileName.startsWith(`${repositoryFolder}/`),
  )
  const relative = (f: any): string =>
    f.fileName.slice(repositoryFolder.length + 1)
  const idPrefix = `4_z${bucketId}_`
  const rows = inFolder
    .filter((f) => resticName.test(relative(f)))
    .sort(
      (a, b) =>
        Number(currentNameInRepository(b) === true) -
        Number(currentNameInRepository(a) === true),
    )
    .map((f) => [
      relative(f),
      f.fileId.startsWith(idPrefix)
        ? f.fileId.slice(idPrefix.length)
        : `=${f.fileId}`,
      f.action,
      f.uploadTimestamp,
      currentNameInRepository(f) === true ? "nameOnly" : "unproven",
    ])
  const sections: [string, unknown][] = [
    [
      "tasks",
      list(
        nas.tasks.map(({ asMade, ...t }: any) => ({
          ...t,
          notAsMade: Object.keys(asMade).filter((k) => !asMade[k]),
        })),
      ),
    ],
    [
      "keyUse",
      {
        credentials: list(nas.credentials),
        users: list(nas.usersOfThoseCredentials, 4),
        cloudSyncs: {
          count: nas.cloudSyncs.length,
          enabled: nas.cloudSyncs.filter((s: any) => s.enabled).length,
          credentials: list(syncCredentials, 4),
        },
        cronJobs: list(nas.cronJobs),
      },
    ],
    [
      "fixture",
      nas.fixture && { ...nas.fixture, files: list(nas.fixture.files, 3) },
    ],
    [
      "snapshots",
      {
        ...list(
          nas.repository.snapshots?.map((s: any) => ({
            ...s,
            id: s.id.slice(0, 8),
          })),
          8,
        ),
        ...notOpened,
      },
    ],
    [
      "otherVersions",
      {
        gamingPc: files.filter((f) =>
          f.fileName.startsWith("counted/gaming-pc-trial/"),
        ).length,
        elsewhere: files.filter(
          (f) =>
            !f.fileName.startsWith("counted/gaming-pc-trial/") &&
            !f.fileName.startsWith(`${repositoryFolder}/`),
        ).length,
        otherNamesInTheFailedNight: inFolder.length - rows.length,
        unproven: "none of these was compared with a repository",
      },
    ],
    // The documented policy is one rule: every file, hidden versions deleted
    // after 3 days and nothing hidden by age. Rules are not shown.
    [
      "lifecycleRules",
      (() => {
        const threeDays =
          lifecycleRules.length === 1 &&
          lifecycleRules[0].fileNamePrefix === "" &&
          lifecycleRules[0].daysFromHidingToDeleting === 3 &&
          (lifecycleRules[0].daysFromUploadingToHiding ?? null) === null
        return {
          count: lifecycleRules.length,
          isTheThreeDayRule: threeDays,
          ...(!threeDays && {
            unproven: "the rules differ from the documented policy",
          }),
        }
      })(),
    ],
    [
      "keys",
      list(
        keys.map((k) => ({
          isTrialName: k.keyName === keyName,
          id: ending(k.applicationKeyId),
          isSavedId: k.applicationKeyId === keyId,
          capabilities: k.capabilities.join(" "),
          limitedToCounted: k.namePrefix === "counted/",
          onlyThisBucket:
            k.bucketIds?.length === 1 && k.bucketIds[0] === bucketId,
        })),
      ),
    ],
    [
      "onePassword",
      {
        account,
        trialVault,
        masterVault,
        items: list(
          items.map((i) => ({
            id: i.id,
            title: i.title,
            version: i.version,
            created: i.created_at,
            updated: i.updated_at,
          })),
        ),
        savedKeyId: keyId ? ending(keyId) : null,
      },
    ],
  ]
  const count = sections.length + 1
  // The rows are packed without loss: brotli, then base64, of their JSON.
  const printed = (shown: number): string =>
    [
      `INVENTORY START: ${count} sections follow.`,
      ...sections.map(([name, value]) => `${name}: ${JSON.stringify(value)}`),
      `failedNightVersions: ${JSON.stringify({
        count: rows.length,
        shown,
        idPrefix,
        columns: ["name", "id", "action", "uploadedMs", "match"],
        ownership: "unproven: a matching name does not say who wrote a version",
        ...(shown < rows.length && {
          unproven: `${rows.length - shown} not shown`,
        }),
        ...notOpened,
        brotliBase64: brotliCompressSync(
          JSON.stringify(rows.slice(0, shown)),
        ).toString("base64"),
      })}`,
      `INVENTORY END: ${count} sections.`,
    ].join("\n")
  let shown = Math.min(rows.length, mostRows)
  while (shown > 0 && printed(shown).length > mostPrinted) shown--
  if (printed(shown).length > mostPrinted) {
    throw new Error("The result is too long to be kept, even with no rows.")
  }
  logger.info(printed(shown))
  logger.info("NOTHING WAS CHANGED.")
}

export default run
export type { InventoryPorts }
