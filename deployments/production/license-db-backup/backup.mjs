// Nightly export of the license service's Cloudflare D1 database into $BACKUP_DIR, the backup's own NAS share, which a
// TrueNAS Backblaze cloud sync task uploads. Each run keeps one folder, <UTC stamp>/, and only after the export restores
// into an empty database whose schema and row counts match the live one. The folder holds schema.sql.enc and
// data.sql.enc, encrypted for a private key that the cluster never holds, and SHA256SUMS. With `check` it only reads
// the share, and fails unless the newest copy is there, from the last nightly run and unchanged. With `offsite` it only
// lists Backblaze, and fails unless the last nightly copy is in the bucket. `decrypt <copy folder> <new folder>` opens a
// copy with $PRIVATE_KEY_FILE. See README.md.
//
// The export holds account emails and secret hashes, so nothing printed here may carry a row, the API token or the
// download address, which reads the whole file without the token. An error from Cloudflare, the network or SQLite can
// quote any of them, so only its status and codes are printed.
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from "node:crypto"
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"

const required = (name) => {
  const value = process.env[name]
  if (!value) {
    throw new Error(`${name} must be set`)
  }
  return value
}

// Opening a copy takes its folders as arguments, and the offsite check reads no share.
const backupDir = ["decrypt", "offsite"].includes(process.argv[2])
  ? undefined
  : required("BACKUP_DIR")
const retention = Number(process.env.RETENTION_COUNT ?? "30")
if (!Number.isInteger(retention) || retention < 1) {
  throw new Error("RETENTION_COUNT must be a positive integer")
}
const apiBase =
  process.env.CLOUDFLARE_API_BASE ?? "https://api.cloudflare.com/client/v4"

const REQUEST_TIMEOUT_MS = 60_000
const EXPORT_TIMEOUT_MS = 5 * 60_000
// The hour, UTC, of the export CronJob's schedule.
const EXPORT_HOUR_UTC = 8
// The export CronJob may start an hour late and run for 15 minutes.
const EXPORT_GRACE_MS = 2 * 60 * 60_000
// The cloud sync of the share starts at 06:00 at home, 11:00 UTC in winter. This leaves it until 16:00 UTC.
const OFFSITE_GRACE_MS = 8 * 60 * 60_000
const b2Base = process.env.B2_API_BASE ?? "https://api.backblazeb2.com"
// The bucket folder of the license backup's sync task (apps/truenas, vars/cloudsync.yml).
const OFFSITE_FOLDER = "license-db/"
// The bucket of the sync task, as apps/truenas names it.
const OFFSITE_BUCKET = "smith-simms-family-truenas"
const FILES = ["schema.sql", "data.sql"]
const encrypted = (name) => `${name}.enc`
const SUMS = "SHA256SUMS"
const RUN_FOLDER = /^\d{8}T\d{6}Z$/
const PARTIAL_FOLDER = /^\.\d{8}T\d{6}Z\.partial$/

// The name of a run's folder: its start as YYYYMMDDTHHMMSSZ.
const stampOf = (date) => date.toISOString().replace(/[-:]|\.\d{3}/g, "")

const api = async (operation, body) => {
  const account = required("CLOUDFLARE_ACCOUNT_ID")
  const database = required("D1_DATABASE_ID")
  const response = await fetch(
    `${apiBase}/accounts/${account}/d1/database/${database}/${operation}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${required("CLOUDFLARE_API_TOKEN")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  ).catch(() => {
    throw new Error(`The D1 ${operation} request failed`)
  })
  const envelope = await response.json().catch(() => undefined)
  if (!response.ok || !envelope?.success) {
    const codes = (envelope?.errors ?? [])
      .map(({ code }) => code)
      .filter(Number.isInteger)
    throw new Error(
      `D1 ${operation} answered HTTP ${response.status}${codes.length > 0 ? `, error codes ${codes.join(", ")}` : ""}`,
    )
  }
  return envelope.result
}

const download = async (url) => {
  let response
  let body
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    body = Buffer.from(await response.arrayBuffer())
  } catch {
    throw new Error("The export download failed")
  }
  if (!response.ok) {
    throw new Error(`The export download answered HTTP ${response.status}`)
  }
  return body
}

// D1 builds the file while it is polled and cancels the export when polling stops.
const exportSql = async (dumpOptions) => {
  const deadline = Date.now() + EXPORT_TIMEOUT_MS
  let bookmark
  while (Date.now() < deadline) {
    const step = await api("export", {
      output_format: "polling",
      dump_options: dumpOptions,
      current_bookmark: bookmark,
    })
    if (step.success === false || step.status === "error") {
      throw new Error("D1 reported that the export failed")
    }
    if (step.status === "complete") {
      return download(step.result.signed_url)
    }
    bookmark = step.at_bookmark
    await sleep(1000)
  }
  throw new Error("D1 export did not finish in time")
}

const query = async (sql) => (await api("query", { sql }))[0].results

const TABLES = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_cf!_%' ESCAPE '!' ORDER BY name`

// SQLite's own indexes have no statement, and follow from their table's.
const SCHEMA = `SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL
  AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_cf!_%' ESCAPE '!' ORDER BY type, name`

// Each table, index, view and trigger, with the statement that makes it.
const readSchema = async (run) =>
  new Map(
    (await run(SCHEMA)).map(({ type, name, sql }) => [`${type} ${name}`, sql]),
  )

const countsSql = (tables) =>
  `SELECT ${tables.map((name, i) => `(SELECT count(*) FROM "${name.replaceAll('"', '""')}") AS c${i}`).join(", ")}`

const countRows = async (run) => {
  const tables = (await run(TABLES)).map(({ name }) => name)
  if (tables.length === 0) {
    return new Map()
  }
  const [row] = await run(countsSql(tables))
  return new Map(tables.map((name, i) => [name, row[`c${i}`]]))
}

// Loads the schema, then the data, the way `wrangler d1 execute` restores them: foreign keys on, checked at the end of
// each file.
const restoredCopy = async (files) => {
  const restored = new DatabaseSync(":memory:")
  try {
    for (const file of files) {
      const sql = await readFile(file, "utf8")
      try {
        restored.exec("BEGIN")
        restored.exec(sql)
        restored.exec("COMMIT")
      } catch (error) {
        throw new Error(
          `${path.basename(file)} does not restore: SQLite error ${error.errcode} (${error.errstr})`,
        )
      }
    }
    const run = (sql) => restored.prepare(sql).all()
    return { schema: await readSchema(run), counts: await countRows(run) }
  } finally {
    restored.close()
  }
}

// A row written while the export runs could hide a lost one, so a night when a count moves keeps no copy.
const compare = (before, after, restored) => {
  const tables = new Set([
    ...before.keys(),
    ...after.keys(),
    ...restored.keys(),
  ])
  const wrong = []
  for (const table of [...tables].sort()) {
    const count = restored.get(table)
    const matches =
      count !== undefined &&
      before.get(table) === count &&
      after.get(table) === count
    console.log(
      `${matches ? "ok  " : "FAIL"} ${table}: ${count ?? "missing"} restored, ${before.get(table) ?? "missing"} live before, ${after.get(table) ?? "missing"} after`,
    )
    if (!matches) {
      wrong.push(table)
    }
  }
  if (wrong.length > 0) {
    throw new Error(
      `The restored copy does not match the live database: ${wrong.join(", ")}`,
    )
  }
  return tables.size
}

// A file cut off after its last table still restores and counts right, without the indexes that follow.
const compareSchema = (live, restored) => {
  const wrong = [...new Set([...live.keys(), ...restored.keys()])]
    .filter((object) => live.get(object) !== restored.get(object))
    .sort()
  if (wrong.length > 0) {
    throw new Error(
      `The restored schema does not match the live database: ${wrong.join(", ")}`,
    )
  }
}

// An encrypted file is the file's own AES-256-GCM key, wrapped with the RSA public key (2 bytes of length first),
// then the 12-byte nonce, the ciphertext and the 16-byte tag.
const oaep = (key) => ({
  key,
  padding: constants.RSA_PKCS1_OAEP_PADDING,
  oaepHash: "sha256",
})

const encrypt = (plain, publicKey) => {
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const wrapped = publicEncrypt(oaep(publicKey), key)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(wrapped.length)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  return Buffer.concat([
    length,
    wrapped,
    nonce,
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ])
}

const decrypt = (sealed, privateKey) => {
  const start = 2 + sealed.readUInt16BE(0)
  const key = privateDecrypt(oaep(privateKey), sealed.subarray(2, start))
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    sealed.subarray(start, start + 12),
  )
  decipher.setAuthTag(sealed.subarray(-16))
  return Buffer.concat([
    decipher.update(sealed.subarray(start + 12, -16)),
    decipher.final(),
  ])
}

// The SHA256SUMS of a copy folder's encrypted files, as sha256sum writes it.
const sums = async (folder) => {
  const lines = []
  for (const name of FILES.map(encrypted)) {
    const sum = createHash("sha256")
      .update(await readFile(path.join(folder, name)))
      .digest("hex")
    lines.push(`${sum}  ${name}\n`)
  }
  return lines.join("")
}

const foldersMatching = async (pattern) =>
  (await readdir(backupDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort()

const remove = (name) =>
  rm(path.join(backupDir, name), { recursive: true, force: true })

const backUp = async () => {
  process.umask(0o077)
  // Read first, so a bad key fails the run before the export blocks the database.
  const publicKey = createPublicKey(await readFile(required("PUBLIC_KEY_FILE")))
  await mkdir(backupDir, { recursive: true })
  // Left by a run that was killed. The CronJob forbids two runs at once.
  for (const name of await foldersMatching(PARTIAL_FOLDER)) {
    await remove(name)
  }

  const stamp = stampOf(new Date())
  const partial = path.join(backupDir, `.${stamp}.partial`)
  // Outside the share: the cloud sync uploads whatever the share holds, hidden folders included, and an unchecked
  // export must not reach it.
  const staging = await mkdtemp(path.join(os.tmpdir(), "license-db-backup-"))
  try {
    const schema = await readSchema(query)
    const before = await countRows(query)
    for (const [name, dumpOptions] of [
      [FILES[0], { no_data: true }],
      [FILES[1], { no_schema: true }],
    ]) {
      await writeFile(path.join(staging, name), await exportSql(dumpOptions))
    }
    const after = await countRows(query)

    const restored = await restoredCopy(
      FILES.map((name) => path.join(staging, name)),
    )
    compareSchema(schema, restored.schema)
    const tables = compare(before, after, restored.counts)

    await mkdir(partial)
    for (const name of FILES) {
      await writeFile(
        path.join(partial, encrypted(name)),
        encrypt(await readFile(path.join(staging, name)), publicKey),
      )
    }
    await writeFile(path.join(partial, SUMS), await sums(partial))
    await rename(partial, path.join(backupDir, stamp))
    console.log(`Kept ${stamp}: ${tables} tables restored and matched.`)
  } finally {
    await rm(staging, { recursive: true, force: true })
    await rm(partial, { recursive: true, force: true })
  }

  // By count, not age: when backups stop working, the old copies stay.
  for (const name of (await foldersMatching(RUN_FOLDER)).slice(0, -retention)) {
    console.log(`Pruning ${name}`)
    await remove(name)
  }
}

// The start of the latest nightly run that has had the grace to finish.
const lastDueRun = (grace) => {
  const due = new Date(Date.now() - grace)
  if (due.getUTCHours() < EXPORT_HOUR_UTC) {
    due.setUTCDate(due.getUTCDate() - 1)
  }
  return due.setUTCHours(EXPORT_HOUR_UTC, 0, 0, 0)
}

// Fails unless the folder is named for a time between the run due and now.
const requireDue = (name, grace) => {
  const taken = new Date(
    name.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"),
  )
  const due = lastDueRun(grace)
  // Stated as what passes, so a name that is no date, and reads as NaN, fails. A date that does not exist, such as
  // 31 November, reads as a later day, so the date must also give the name back.
  if (!(taken >= due && taken <= Date.now() && stampOf(taken) === name)) {
    throw new Error(
      `The newest copy, ${name}, is not dated between the run due ${new Date(due).toISOString()} and now`,
    )
  }
}

// The job's own success says nothing about a copy that was removed or damaged afterwards.
const check = async () => {
  const newest = (await foldersMatching(RUN_FOLDER)).at(-1)
  if (!newest) {
    throw new Error("The share holds no copy")
  }
  requireDue(newest, EXPORT_GRACE_MS)
  const folder = path.join(backupDir, newest)
  if (
    (await sums(folder)) !== (await readFile(path.join(folder, SUMS), "utf8"))
  ) {
    throw new Error(`The files of ${newest} do not match its ${SUMS}`)
  }
  console.log(`The newest copy, ${newest}, is there and unchanged.`)
}

// Only the status and Backblaze's error code are printed: a message can quote the key.
const b2 = async (operation, url, authorization) => {
  const response = await fetch(url, {
    headers: { authorization },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => {
    throw new Error(`The Backblaze ${operation} request failed`)
  })
  const body = await response.json().catch(() => undefined)
  if (!response.ok || !body) {
    const code = /^[a-z_]+$/.test(body?.code) ? `, ${body.code}` : ""
    throw new Error(
      `Backblaze ${operation} answered HTTP ${response.status}${code}`,
    )
  }
  return body
}

// The share's check and the sync can both succeed while the bucket lacks the copy, so this asks the bucket. The key can
// only read, in one bucket, in the copies' own folder.
const offsite = async () => {
  const basic = Buffer.from(
    `${required("B2_KEY_ID")}:${required("B2_APPLICATION_KEY")}`,
  ).toString("base64")
  const session = await b2(
    "sign-in",
    `${b2Base}/b2api/v4/b2_authorize_account`,
    `Basic ${basic}`,
  )
  const { apiUrl, allowed } = session.apiInfo.storageApi
  const writes = allowed.capabilities.filter((name) =>
    /^(write|delete)/.test(name),
  )
  if (
    allowed.buckets?.length !== 1 ||
    allowed.buckets[0].name !== OFFSITE_BUCKET ||
    allowed.namePrefix !== OFFSITE_FOLDER ||
    writes.length > 0
  ) {
    throw new Error(
      `The Backblaze key is not the one this check needs: it must only read, in the bucket ${OFFSITE_BUCKET}, under the name prefix ${OFFSITE_FOLDER}`,
    )
  }
  // One page holds 1000 names, many times what 30 copies of 3 files need.
  const list = new URL(`${apiUrl}/b2api/v4/b2_list_file_names`)
  list.searchParams.set("bucketId", allowed.buckets[0].id)
  list.searchParams.set("prefix", OFFSITE_FOLDER)
  list.searchParams.set("maxFileCount", "1000")
  const { files } = await b2("listing", list, session.authorizationToken)
  const copies = new Map()
  for (const { fileName, contentLength } of files) {
    const [stamp, name, ...deeper] = fileName
      .slice(OFFSITE_FOLDER.length)
      .split("/")
    if (RUN_FOLDER.test(stamp) && deeper.length === 0 && contentLength > 0) {
      copies.set(stamp, (copies.get(stamp) ?? new Set()).add(name))
    }
  }
  const newest = [...copies.keys()].sort().at(-1)
  if (!newest) {
    throw new Error("Backblaze holds no copy")
  }
  requireDue(newest, OFFSITE_GRACE_MS)
  const missing = [...FILES.map(encrypted), SUMS].filter(
    (name) => !copies.get(newest).has(name),
  )
  if (missing.length > 0) {
    throw new Error(`Backblaze lacks ${missing.join(", ")} of ${newest}`)
  }
  console.log(`The newest copy, ${newest}, is in Backblaze.`)
}

const open = async (copy, target) => {
  if (!copy || !target) {
    throw new Error("Usage: decrypt <copy folder> <new folder>")
  }
  process.umask(0o077)
  const privateKey = createPrivateKey(
    await readFile(required("PRIVATE_KEY_FILE")),
  )
  await mkdir(target)
  for (const name of FILES) {
    const sealed = await readFile(path.join(copy, encrypted(name)))
    await writeFile(path.join(target, name), decrypt(sealed, privateKey))
  }
  console.log(`Decrypted ${copy} into ${target}.`)
}

const [command, ...args] = process.argv.slice(2)
const [task, what] = {
  check: [check, "copy check"],
  offsite: [offsite, "Backblaze check"],
  decrypt: [() => open(...args), "decryption"],
}[command] ?? [backUp, "backup"]
task().catch((error) => {
  console.error(`License database ${what} failed: ${error.message}`)
  process.exitCode = 1
})
