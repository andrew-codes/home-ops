// Nightly export of the license service's Cloudflare D1 database into $BACKUP_DIR, a folder on the NAS share that the
// TrueNAS Backblaze cloud sync uploads. Each run keeps one folder, <UTC stamp>/, and only after the export restores
// into an empty database whose schema and row counts match the live one. The folder holds schema.sql.enc and
// data.sql.enc, encrypted for a private key that the cluster never holds, and SHA256SUMS. With `check` it only reads
// the share, and fails unless the newest copy is there, from the last nightly run and unchanged. `decrypt <copy folder> <new folder>`
// opens a copy with $PRIVATE_KEY_FILE. See README.md.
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

// Opening a copy takes its folders as arguments.
const backupDir =
  process.argv[2] === "decrypt" ? undefined : required("BACKUP_DIR")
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
const FILES = ["schema.sql", "data.sql"]
const encrypted = (name) => `${name}.enc`
const SUMS = "SHA256SUMS"
const RUN_FOLDER = /^\d{8}T\d{6}Z$/
const PARTIAL_FOLDER = /^\.\d{8}T\d{6}Z\.partial$/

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

  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")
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

// The start of the latest nightly run that has had time to finish.
const lastDueRun = () => {
  const due = new Date(Date.now() - EXPORT_GRACE_MS)
  if (due.getUTCHours() < EXPORT_HOUR_UTC) {
    due.setUTCDate(due.getUTCDate() - 1)
  }
  return due.setUTCHours(EXPORT_HOUR_UTC, 0, 0, 0)
}

// The job's own success says nothing about a copy that was removed or damaged afterwards.
const check = async () => {
  const newest = (await foldersMatching(RUN_FOLDER)).at(-1)
  if (!newest) {
    throw new Error("The share holds no copy")
  }
  const taken = Date.parse(
    newest.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"),
  )
  const due = lastDueRun()
  // Stated as what passes, so a name that is no date, and reads as NaN, fails.
  if (!(taken >= due && taken <= Date.now())) {
    throw new Error(
      `The newest copy, ${newest}, is not dated between the run due ${new Date(due).toISOString()} and now`,
    )
  }
  const folder = path.join(backupDir, newest)
  if (
    (await sums(folder)) !== (await readFile(path.join(folder, SUMS), "utf8"))
  ) {
    throw new Error(`The files of ${newest} do not match its ${SUMS}`)
  }
  console.log(`The newest copy, ${newest}, is there and unchanged.`)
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
const [task, what] =
  command === "check"
    ? [check, "copy check"]
    : command === "decrypt"
      ? [() => open(...args), "decryption"]
      : [backUp, "backup"]
task().catch((error) => {
  console.error(`License database ${what} failed: ${error.message}`)
  process.exitCode = 1
})
