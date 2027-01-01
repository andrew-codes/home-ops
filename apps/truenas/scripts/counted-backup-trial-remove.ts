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
  type Run,
} from "./b2-key"

/**
 * nx run truenas:counted-backup-trial-remove: removes the counted backup trial's
 * two backup tasks, their credential, its Backblaze key and its two 1Password
 * items. Andrew runs it. It reads each again before it removes it, stops on
 * anything that is not as the trial made it and ends with REMOVED; running it
 * again after an interruption finishes the rest. It deletes no stored file, since nothing
 * shows who uploaded one, and no file on the NAS.
 */

const itemTitle = "truenas-counted-backups"
const keyName = "smith-simms-truenas-counted-2cb8798c"
const capabilities = [
  "listAllBucketNames",
  "listBuckets",
  "listFiles",
  "readFiles",
  "writeFiles",
  "deleteFiles",
]
// The two tasks and the credential, as the NAS part names them.
const nasTargets = [
  'the task "Counted backup trial - gaming-pc"',
  'the task "Counted backup trial - failed attempt"',
  'the credential "Backblaze B2 counted backups"',
]
const keyTarget = `the Backblaze key ${keyName}`
// Why the NAS part stops, by the word it says. Nothing else it says is printed.
const nasStops: Record<string, string> = {
  credential:
    "a credential with the trial's ID, name or key is not the listed one",
  destination: "the trial's credential does not point where the trial set it",
  "task-id":
    "a backup task with a trial task's ID or name is not the listed one",
  "task-made": "a trial task is not as the trial made it",
  "task-running": "a trial task is running",
  "credential-used": "something else uses the trial's credential",
  changed: "a cloud sync, backup task or credential changed",
  "still-listed": "TrueNAS still lists what it was told to delete",
  left: "TrueNAS still holds a task or the credential of the trial",
  unexpected: "an unexpected error",
  ...Object.fromEntries(
    [
      "cloudsync.credentials.query",
      "cloud_backup.query",
      "cloudsync.query",
      "cloud_backup.delete",
      "cloudsync.credentials.delete",
    ].map((method) => [method, `${method} failed`]),
  ),
}
const vault = "home-ops"
const adminVault = "Private"
const adminItem = "backblaze-master-key"
const bucket = "smith-simms-family-truenas"
const files = (name: string): string =>
  path.join(__dirname, "..", "src", "deploy", "files", name)

type RemovePorts = {
  fetch: typeof fetch
  run: Run
  /** ssh to the NAS; returns what it printed, which is not shown as it is. */
  nas: (
    args: string[],
    input: string,
    env: Record<string, string>,
  ) => { status: number | null; stdout: string }
}

const ports: RemovePorts = {
  fetch: realPorts.fetch,
  run: realPorts.run,
  nas: (args, input, env) => {
    const done = spawnSync("ssh", args, {
      input,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    })
    return { status: done.status, stdout: done.stdout ?? "" }
  },
}

type Reply = {
  removed: string[]
  present: string[]
  still: string[]
  others: string
  stopped: string
}

/** What the NAS part printed, when it is nothing but what it may say. */
const nasReply = (
  status: number | null,
  printed: string,
): Reply | undefined => {
  const targets = (list: unknown): boolean =>
    Array.isArray(list) && list.every((t) => nasTargets.includes(t))
  try {
    const said = JSON.parse(printed)
    const known =
      targets(said.removed) &&
      (status === 0
        ? targets(said.present) && /^[0-9a-f]{64}$/.test(said.others)
        : targets(said.still) && Object.hasOwn(nasStops, said.stopped))
    return known ? said : undefined
  } catch {
    return undefined
  }
}

const differs = (what: string): Error =>
  new Error(`Stopped, ${what}. Nothing more was removed.`)

const run = async (
  configurationApi: ConfigurationApi<Configuration>,
  _context?: unknown,
  _options?: unknown,
  remove: RemovePorts = ports,
): Promise<void> => {
  // The account, IDs and key ending that the inventory listed are handed to the
  // run and kept out of this repository.
  const setting = (name: string): string => {
    const value = process.env[name]
    if (!value) throw new Error(`Nothing changed: set ${name}.`)
    return value
  }
  if (setting("OP_VAULT") !== vault) {
    throw new Error(`Nothing changed: set OP_VAULT=${vault}.`)
  }
  const account = setting("OP_ACCOUNT")
  const taskIds = setting("TRIAL_TASK_IDS").split(",").map(Number)
  const credentialId = Number(setting("TRIAL_CREDENTIAL_ID"))
  const keyEnding = setting("TRIAL_KEY_ENDING")
  // Archived in this order: the second holds the key's ID, which a run after a
  // stop needs until nothing else is left.
  const items = [
    [setting("TRIAL_REQUEST_ITEM_ID"), `${itemTitle} request ${keyName}`],
    [setting("TRIAL_ITEM_ID"), itemTitle],
  ]
  const itemTarget = (title: string): string => `the 1Password item "${title}"`
  // The receipt: what became of each thing this command may remove.
  const state = new Map<string, string>(
    [
      ...nasTargets,
      keyTarget,
      ...items.map(([, title]) => itemTarget(title)),
    ].map((target) => [target, "could not be verified"]),
  )
  const found = (target: string, there: boolean) =>
    state.set(target, there ? "still there" : "was already absent")
  const removed = (target: string) => state.set(target, "removed by this run")
  const op = (what: string, args: string[]) =>
    must(remove.run, what, "op", [...args, "--account", account])
  const read = (what: string, args: string[]) =>
    parsed("1Password", op(what, [...args, "--format", "json"]))
  const item = (id: string, from: string): any =>
    read("Reading an item", [
      "item",
      "get",
      id,
      "--vault",
      from,
      "--cache=false",
    ])
  const field = (from: any, label: string): string => {
    const value = from.fields.find((f: any) => f.label === label)?.value
    if (!value) throw differs(`an item has no ${label}`)
    return value
  }
  /** The trial's items not yet archived, found by ID whatever their title. */
  const trialItems = (): string[] => {
    const listed = read("Listing the vault", ["item", "list", "--vault", vault])
    // What this list shows is noted before anything in it can stop the run.
    for (const [id, title] of items) {
      if (listed.some((found: any) => found.id === id)) {
        state.set(itemTarget(title), "still there")
      }
    }
    return listed.flatMap((found: any) => {
      const expected = items.find(([id]) => id === found.id)
      const titled = items.some(([, title]) => title === found.title)
      if (!expected) {
        if (titled) throw differs(`another item is named "${found.title}"`)
        return []
      }
      if (found.title !== expected[1] || found.version !== 1) {
        throw differs(`the 1Password item "${expected[1]}" was changed`)
      }
      return [found.id]
    })
  }

  const removeAccess = async (): Promise<void> => {
    const savedId = items[1][0]
    const present = trialItems()
    for (const [id, title] of items) {
      found(itemTarget(title), present.includes(id))
    }
    const saved = present.includes(savedId) ? item(savedId, vault) : undefined
    const keyId = saved ? field(saved, "s3-key-id") : ""
    if (saved && !keyId.endsWith(keyEnding)) {
      throw differs(`${itemTitle} holds another key than the listed one`)
    }

    const withPorts = { ...realPorts, ...remove }
    const adminFields = item(adminItem, adminVault)
    const admin = await authorize(withPorts, {
      id: field(adminFields, "key-id"),
      key: field(adminFields, "password"),
    })
    if (!admin) throw new Error("Backblaze refuses the master key.")

    /** The bucket, when its rule is still the three-day one. */
    const readBucket = async (): Promise<{ id: string; rules: string }> => {
      const { buckets } = await call(withPorts, admin, "b2_list_buckets", {
        accountId: admin.accountId,
        bucketName: bucket,
      })
      if (buckets.length !== 1) throw differs(`there is no bucket ${bucket}`)
      const rules = buckets[0].lifecycleRules
      const threeDays =
        rules.length === 1 &&
        rules[0].fileNamePrefix === "" &&
        rules[0].daysFromHidingToDeleting === 3 &&
        (rules[0].daysFromUploadingToHiding ?? null) === null
      if (!threeDays)
        throw differs("the lifecycle rule is not the three-day one")
      return { id: buckets[0].bucketId, rules: JSON.stringify(rules) }
    }
    const before = await readBucket()
    const region = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(
      admin.s3ApiUrl ?? "",
    )?.[1]
    if (!region) throw differs("Backblaze named no S3 address of its own")

    /** The trial's key, or nothing once it is deleted. */
    const keys = async (): Promise<any[]> => {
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
      if (found.some((k) => k.applicationKeyId === keyId)) {
        state.set(keyTarget, "still there")
      }
      const trials = (k: any): boolean =>
        k.applicationKeyId === keyId &&
        k.keyName === keyName &&
        k.namePrefix === "counted/" &&
        k.bucketIds?.length === 1 &&
        k.bucketIds[0] === before.id &&
        [...k.capabilities].sort().join() === [...capabilities].sort().join()
      if (found.length > 1 || !found.every(trials)) {
        throw differs(`the Backblaze key named ${keyName} is not the trial's`)
      }
      return found
    }
    found(keyTarget, (await keys()).length > 0)

    const user = await configurationApi.get("truenas/username")
    const { host, env, login } = await nasLogin(
      remove,
      configurationApi,
      "truenas:counted-backup-trial-remove",
    )
    const source = (name: string): string =>
      `base64.b64decode("${fs.readFileSync(files(name)).toString("base64")}")`
    const program = [
      "import base64",
      'n = {"__name__": "inventory"}',
      `exec(${source("counted-backup-trial-inventory.py")}, n)`,
      'n["__name__"] = "__main__"',
      `exec(${source("counted-backup-trial-remove.py")}, n)`,
    ].join("; ")
    // A removal is handed the digest of everything else that it must still find.
    const nas = (removing: boolean, others?: string) =>
      login((file) =>
        withHostKeyPin(
          [host],
          async ({ ownConnectionArgs }) => {
            const done = remove.nas(
              [
                ...ownConnectionArgs,
                ...sshOptions,
                "-i",
                file,
                `${user}@${host.address}`,
                `python3 -c '${program}'`,
              ],
              JSON.stringify({
                keyId,
                remove: removing,
                tasks: taskIds,
                credential: credentialId,
                endpoint: admin.s3ApiUrl,
                region,
                others,
              }),
              env,
            )
            const said = nasReply(done.status, done.stdout)
            const stopped = (why: string) =>
              new Error(`Stopped on the NAS (exit ${done.status}): ${why}.`)
            if (!said) throw stopped("its reply could not be read")
            // Only the receipt at the end speaks of a thing: a later read can
            // still take back what this reply says.
            for (const what of said.removed) removed(what)
            if (done.status !== 0) {
              for (const what of said.still) state.set(what, "still there")
              throw stopped(nasStops[said.stopped])
            }
            return said
          },
          { user, skip: true },
        ),
      )
    /** A run that says it is done must also list nothing of the trial. */
    const confirmGone = ({ present }: Reply) => {
      for (const target of present) state.set(target, "still there")
      if (present.length)
        throw differs("TrueNAS still lists the trial's things")
    }
    const first = await nas(false)
    const { others } = first
    for (const target of nasTargets) {
      found(target, first.present.includes(target))
    }
    // A removal whose answer is lost may have happened.
    for (const target of first.present) {
      state.set(target, "could not be verified")
    }
    confirmGone(await nas(true, others))

    // The key goes only once the NAS reads back clean.
    for (const { applicationKeyId } of await keys()) {
      state.set(keyTarget, "could not be verified")
      await call(withPorts, admin, "b2_delete_key", { applicationKeyId })
      if ((await keys()).length > 0) {
        throw differs(`Backblaze still lists the key ${keyName}`)
      }
      removed(keyTarget)
    }

    for (const [id, title] of items) {
      if (!trialItems().includes(id)) continue
      state.set(itemTarget(title), "could not be verified")
      // Archived, so that 1Password can still give it back.
      op(`Archiving ${title}`, [
        "item",
        "delete",
        id,
        "--vault",
        vault,
        "--archive",
      ])
      if (trialItems().includes(id)) {
        throw differs("an item that was archived is still listed")
      }
      removed(itemTarget(title))
    }

    // Read back.
    const last = await nas(false)
    confirmGone(last)
    if (last.others !== others || (await readBucket()).rules !== before.rules) {
      throw differs("the cloud syncs or the lifecycle rule changed")
    }
    logger.info(
      "Unchanged: the three-day lifecycle rule, every cloud sync task and every other backup task and credential.",
    )
    // An item archived early can be listed again by a later read.
    if ([...state.values()].includes("still there")) {
      throw differs("something of the trial is listed again")
    }
  }

  try {
    await removeAccess()
  } finally {
    for (const [target, what] of state) logger.info(`${target}: ${what}.`)
    logger.info(
      "Stays, not read or touched: every stored file under counted/, since nothing shows who uploaded it, and the folder /mnt/tank/counted-backup-trial-fixture with its files.",
    )
  }
  logger.info(
    "REMOVED: the trial's tasks, credential, key and 1Password items.",
  )
}

export default run
export type { RemovePorts }
