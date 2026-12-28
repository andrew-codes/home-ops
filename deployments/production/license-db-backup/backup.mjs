// Nightly export of the license service's Cloudflare D1 database into $BACKUP_DIR, a folder on the NAS share that the
// TrueNAS Backblaze cloud sync uploads. Each run keeps one folder, <UTC stamp>/, holding schema.sql and data.sql, and
// only after both restore into an empty database whose row counts match the live one. See README.md.
//
// The export holds account emails and secret hashes, so nothing printed here may carry a row, the API token or the
// download address, which reads the whole file without the token.
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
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

const token = required("CLOUDFLARE_API_TOKEN")
const account = required("CLOUDFLARE_ACCOUNT_ID")
const database = required("D1_DATABASE_ID")
const backupDir = required("BACKUP_DIR")
const retention = Number(process.env.RETENTION_COUNT ?? "30")
if (!Number.isInteger(retention) || retention < 1) {
  throw new Error("RETENTION_COUNT must be a positive integer")
}
const apiBase =
  process.env.CLOUDFLARE_API_BASE ?? "https://api.cloudflare.com/client/v4"

const REQUEST_TIMEOUT_MS = 60_000
const EXPORT_TIMEOUT_MS = 5 * 60_000
const RUN_FOLDER = /^\d{8}T\d{6}Z$/
const PARTIAL_FOLDER = /^\.\d{8}T\d{6}Z\.partial$/

const api = async (operation, body) => {
  const response = await fetch(
    `${apiBase}/accounts/${account}/d1/database/${database}/${operation}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  )
  const envelope = await response.json().catch(() => undefined)
  if (!response.ok || !envelope?.success) {
    const reasons = (envelope?.errors ?? [])
      .map(({ code, message }) => `${code} ${message}`)
      .join("; ")
    throw new Error(
      `D1 ${operation} answered HTTP ${response.status}${reasons ? `: ${reasons}` : ""}`,
    )
  }
  return envelope.result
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
      throw new Error(`D1 export failed: ${step.error ?? "no reason given"}`)
    }
    if (step.status === "complete") {
      // fetch names the address in its errors, so they are replaced.
      const file = await fetch(step.result.signed_url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => {
        throw new Error("The export download failed")
      })
      if (!file.ok) {
        throw new Error(`The export download answered HTTP ${file.status}`)
      }
      return Buffer.from(await file.arrayBuffer())
    }
    bookmark = step.at_bookmark
    await sleep(1000)
  }
  throw new Error("D1 export did not finish in time")
}

const query = async (sql) => (await api("query", { sql }))[0].results

const TABLES = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT LIKE '!_cf!_%' ESCAPE '!' ORDER BY name`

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
const restoredCounts = async (files) => {
  const restored = new DatabaseSync(":memory:")
  try {
    for (const file of files) {
      const sql = await readFile(file, "utf8")
      try {
        restored.exec("BEGIN")
        restored.exec(sql)
        restored.exec("COMMIT")
      } catch (error) {
        // SQLite quotes the text it stopped at, which can be a row's value.
        const reason = error.message.replace(/["'`].*/s, "...")
        throw new Error(`${path.basename(file)} does not restore: ${reason}`)
      }
    }
    return await countRows((sql) => restored.prepare(sql).all())
  } finally {
    restored.close()
  }
}

// The live database can change while it is exported, so a table's restored count only has to lie between its counts
// before and after the export.
const compare = (before, after, restored) => {
  const tables = new Set([
    ...before.keys(),
    ...after.keys(),
    ...restored.keys(),
  ])
  const wrong = []
  for (const table of [...tables].sort()) {
    const counts = [before.get(table), after.get(table)]
    const count = restored.get(table)
    const matches =
      count !== undefined &&
      !counts.includes(undefined) &&
      count >= Math.min(...counts) &&
      count <= Math.max(...counts)
    console.log(
      `${matches ? "ok  " : "FAIL"} ${table}: ${count ?? "missing"} restored, ${counts[0] ?? "missing"} live before, ${counts[1] ?? "missing"} after`,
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

const foldersMatching = async (pattern) =>
  (await readdir(backupDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
    .map((entry) => entry.name)
    .sort()

const remove = (name) =>
  rm(path.join(backupDir, name), { recursive: true, force: true })

const backUp = async () => {
  process.umask(0o077)
  await mkdir(backupDir, { recursive: true })
  // Left by a run that was killed. The CronJob forbids two runs at once.
  for (const name of await foldersMatching(PARTIAL_FOLDER)) {
    await remove(name)
  }

  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")
  const partial = path.join(backupDir, `.${stamp}.partial`)
  await mkdir(partial)
  try {
    const before = await countRows(query)
    const files = []
    for (const [name, dumpOptions] of [
      ["schema.sql", { no_data: true }],
      ["data.sql", { no_schema: true }],
    ]) {
      const file = path.join(partial, name)
      await writeFile(file, await exportSql(dumpOptions))
      files.push(file)
    }
    const after = await countRows(query)

    // Reads the files back from the share, so what is checked is what is kept.
    const tables = compare(before, after, await restoredCounts(files))
    await rename(partial, path.join(backupDir, stamp))
    console.log(`Kept ${stamp}: ${tables} tables restored and matched.`)
  } finally {
    await rm(partial, { recursive: true, force: true })
  }

  // By count, not age: when backups stop working, the old copies stay.
  for (const name of (await foldersMatching(RUN_FOLDER)).slice(0, -retention)) {
    console.log(`Pruning ${name}`)
    await remove(name)
  }
}

backUp().catch((error) => {
  console.error(`License database backup failed: ${error.message}`)
  process.exitCode = 1
})
