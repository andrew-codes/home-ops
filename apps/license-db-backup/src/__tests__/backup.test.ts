// Intent (HOO-450's approved part nightly-backup): each night the license service's D1 database is exported as a schema
// file and a data file, a copy is kept only when restoring both gives the live database's rows, and the export, which
// holds account emails and secret hashes, stays private and out of the log.
//
// The script runs as the CronJob runs it, against a stand-in for Cloudflare's D1 API. The export files are what
// `wrangler d1 export --local` wrote (--no-data, --no-schema, and neither) from a D1 database built with the license
// service's own migrations and holding made-up records.
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")
// Jest's resolver does not know node:sqlite.
const { DatabaseSync } = process.getBuiltinModule("node:sqlite")

const script = path.resolve(
  __dirname,
  "../../../../deployments/production/license-db-backup/backup.mjs",
)
const fixture = (name: string): string =>
  fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8")
const schema = fixture("schema.sql")
const data = fixture("data.sql")

const TOKEN = "d1-token-that-must-not-be-printed"
const SIGNATURE = "download-signature-that-must-not-be-printed"
const PRIVATE = [TOKEN, SIGNATURE, "@example.com", "9f86d081884c7d65"]

const withoutLines = (sql: string, text: string) =>
  sql
    .split("\n")
    .filter((line) => !line.includes(text))
    .join("\n")

type Cloudflare = {
  schema: string
  data: string
  exportError?: string
  downloadStatus?: number
  // Answers the first export request with the finished file, so a check of many cases does not wait between polls.
  atOnce?: boolean
  // Runs on the live database once the data file has been asked for.
  duringExport?: string
}

let server: any
let live: any
let cloudflare: Cloudflare
let requests: Array<{ url: string; authorization?: string; body?: any }>
let backups: string

const answer = (response: any, result: unknown) => {
  response.setHeader("content-type", "application/json")
  response.end(JSON.stringify({ success: true, errors: [], result }))
}

beforeEach(async () => {
  cloudflare = { schema, data }
  requests = []
  live = new DatabaseSync(":memory:")
  for (const sql of [schema, data]) {
    live.exec("BEGIN")
    live.exec(sql)
    live.exec("COMMIT")
  }
  server = http.createServer((request: any, response: any) => {
    let text = ""
    request.on("data", (chunk: string) => (text += chunk))
    request.on("end", () => {
      const body = text ? JSON.parse(text) : undefined
      requests.push({
        url: request.url,
        authorization: request.headers.authorization,
        body,
      })
      if (request.url.startsWith("/download/")) {
        response.statusCode = cloudflare.downloadStatus ?? 200
        response.end(
          request.url.includes("/schema") ? cloudflare.schema : cloudflare.data,
        )
        return
      }
      if (request.url.endsWith("/query")) {
        answer(response, [{ results: live.prepare(body.sql).all() }])
        return
      }
      if (cloudflare.exportError) {
        answer(response, {
          success: false,
          status: "error",
          error: cloudflare.exportError,
        })
        return
      }
      if (!body.current_bookmark && !cloudflare.atOnce) {
        answer(response, {
          success: true,
          status: "active",
          at_bookmark: "00000001",
        })
        return
      }
      const part = body.dump_options.no_data ? "schema" : "data"
      if (part === "data" && cloudflare.duringExport) {
        live.exec(cloudflare.duringExport)
      }
      const { port } = server.address()
      answer(response, {
        success: true,
        status: "complete",
        result: {
          signed_url: `http://127.0.0.1:${port}/download/${part}?sig=${SIGNATURE}`,
        },
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  backups = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "license-db-backup-")),
    "license-service",
  )
})

afterEach(async () => {
  live.close()
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(path.dirname(backups), { recursive: true, force: true })
})

const run = (env: Record<string, string> = {}) =>
  new Promise<{ status: number; output: string }>((resolve) => {
    let output = ""
    const child = spawn(process.execPath, [script], {
      env: {
        CLOUDFLARE_API_BASE: `http://127.0.0.1:${server.address().port}`,
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: "account",
        D1_DATABASE_ID: "database",
        BACKUP_DIR: backups,
        ...env,
      },
    })
    child.stdout.on("data", (chunk: Buffer) => (output += chunk))
    child.stderr.on("data", (chunk: Buffer) => (output += chunk))
    child.on("close", (status: number) => resolve({ status, output }))
  })

const kept = (): string[] => fs.readdirSync(backups).sort()

const expectPrivate = (output: string) => {
  for (const value of PRIVATE) {
    expect(output).not.toContain(value)
  }
}

test("A run keeps the schema file and the data file of an export that restores to the live rows.", async () => {
  const { status, output } = await run()

  expect(output).toContain("ok   controllers: 3 restored")
  expect(output).toContain("ok   accounts: 2 restored")
  expect(status).toBe(0)
  expectPrivate(output)
  const [stamp, ...others] = kept()
  expect(others).toEqual([])
  expect(stamp).toMatch(/^\d{8}T\d{6}Z$/)
  const folder = path.join(backups, stamp)
  expect(fs.readFileSync(path.join(folder, "schema.sql"), "utf8")).toBe(schema)
  expect(fs.readFileSync(path.join(folder, "data.sql"), "utf8")).toBe(data)
  expect(fs.statSync(backups).mode & 0o777).toBe(0o700)
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700)
  expect(fs.statSync(path.join(folder, "data.sql")).mode & 0o777).toBe(0o600)

  const exports = requests
    .filter(
      ({ url, body }) => url.endsWith("/export") && !body.current_bookmark,
    )
    .map(({ body }) => body.dump_options)
  expect(exports).toEqual([{ no_data: true }, { no_schema: true }])
  // The signed address needs no token, and its host is not Cloudflare's API.
  for (const { url, authorization } of requests) {
    expect(authorization).toBe(
      url.startsWith("/download/") ? undefined : `Bearer ${TOKEN}`,
    )
  }
})

test("Rows written while the export runs do not fail it.", async () => {
  cloudflare.duringExport =
    "INSERT INTO mail_counts (address, hour_start, count) VALUES ('192.0.2.7', 1798200000, 1)"

  const { status, output } = await run()

  expect(output).toContain(
    "ok   mail_counts: 0 restored, 0 live before, 1 after",
  )
  expect(status).toBe(0)
})

test.each([
  {
    name: "a data file that lost a row",
    change: { data: withoutLines(data, "'steam'") },
    says: "does not match the live database: entitlements",
  },
  {
    name: "a data file that lost the account a controller refers to",
    change: { data: withoutLines(data, `VALUES('acct-1'`) },
    says: "data.sql does not restore: FOREIGN KEY constraint failed",
  },
  {
    name: "one file holding schema and data, which writes controllers before accounts",
    change: { schema: fixture("full.sql"), data: "" },
    says: "schema.sql does not restore: no such table: main.accounts",
  },
  {
    name: "a data file cut off inside a value",
    change: { data: data.slice(0, data.indexOf("owner@example.com") + 8) },
    says: "data.sql does not restore: unrecognized token: ...",
  },
  {
    name: "an export Cloudflare reports as failed",
    change: { exportError: "D1 DB is overloaded." },
    says: "D1 export failed: D1 DB is overloaded.",
  },
  {
    name: "a download that is refused",
    change: { downloadStatus: 403 },
    says: "The export download answered HTTP 403",
  },
])("$name keeps no copy and prunes nothing.", async ({ change, says }) => {
  fs.mkdirSync(path.join(backups, "20261226T080000Z"), { recursive: true })
  fs.mkdirSync(path.join(backups, "20261227T080000Z"))
  Object.assign(cloudflare, change)

  const { status, output } = await run({ RETENTION_COUNT: "1" })

  expect(output).toContain(says)
  expect(status).toBe(1)
  expectPrivate(output)
  expect(kept()).toEqual(["20261226T080000Z", "20261227T080000Z"])
})

test("A good run prunes the oldest copies over the count and a killed run's partial copy, and nothing else.", async () => {
  for (const name of [
    "20261225T080000Z",
    "20261226T080000Z",
    "20261227T080000Z",
    ".20261227T080000Z.partial",
    "kept-by-hand",
  ]) {
    fs.mkdirSync(path.join(backups, name), { recursive: true })
  }

  const { status } = await run({ RETENTION_COUNT: "2" })

  expect(status).toBe(0)
  const [older, newest, byHand] = kept()
  expect(older).toBe("20261227T080000Z")
  expect(fs.readdirSync(path.join(backups, newest)).sort()).toEqual([
    "data.sql",
    "schema.sql",
  ])
  expect(byHand).toBe("kept-by-hand")
  expect(kept()).toHaveLength(3)
})

// Rule: a copy is kept only when its files restore to the rows the live database holds. Every data file that differs
// from the real export by one line removed, one line repeated, or an end cut off at a line boundary. The expected
// answer comes from the damaged line alone: the export is one statement a line.
test("No data file one line away from the real export is kept unless it still holds every row.", async () => {
  const lines = data.split("\n")
  const isRow = (line: string) =>
    line.startsWith("INSERT INTO ") && !line.includes('"sqlite_sequence"')
  // Without it the foreign keys are checked at each row, and controllers come before accounts.
  const defers = (line: string) => line.startsWith("PRAGMA defer_foreign_keys")
  const cases = lines.flatMap((line, i) => [
    {
      name: `line ${i + 1} removed`,
      damaged: lines.filter((_, j) => j !== i),
      keeps: !isRow(line) && !defers(line),
    },
    {
      name: `line ${i + 1} repeated`,
      damaged: lines.flatMap((other, j) =>
        j === i ? [other, other] : [other],
      ),
      keeps: !isRow(line),
    },
    {
      name: `cut off before line ${i + 1}`,
      damaged: lines.slice(0, i),
      keeps: !lines.slice(i).some(isRow) && !lines.slice(i).some(defers),
    },
  ])
  cloudflare.atOnce = true

  const wrong: string[] = []
  for (const { name, damaged, keeps } of cases) {
    fs.rmSync(backups, { recursive: true, force: true })
    cloudflare.data = damaged.join("\n")

    const { status } = await run()

    if (status !== (keeps ? 0 : 1) || kept().length !== (keeps ? 1 : 0)) {
      wrong.push(name)
    }
  }

  expect(wrong).toEqual([])
  expect(cases.filter(({ keeps }) => !keeps).length).toBeGreaterThan(50)
}, 120_000)

// Rule: a run that keeps no copy removes none, and a run that keeps one leaves the newest RETENTION_COUNT. Every case
// of 0 to 4 earlier copies, a count of 1 to 3, and an export that succeeds or fails.
test("Pruning leaves the newest copies, and a failed run removes none.", async () => {
  const stamps = [1, 2, 3, 4].map((day) => `2026120${day}T080000Z`)
  cloudflare.atOnce = true

  for (const earlier of [0, 1, 2, 3, 4]) {
    for (const count of [1, 2, 3]) {
      for (const fails of [false, true]) {
        fs.rmSync(backups, { recursive: true, force: true })
        fs.mkdirSync(backups)
        for (const name of stamps.slice(0, earlier)) {
          fs.mkdirSync(path.join(backups, name))
        }
        cloudflare.exportError = fails ? "D1 DB is overloaded." : undefined

        await run({ RETENTION_COUNT: String(count) })

        const left = kept()
        const before = stamps.slice(0, earlier)
        if (fails) {
          expect(left).toEqual(before)
        } else {
          expect(left.slice(0, -1)).toEqual(
            before.slice(Math.max(0, earlier - (count - 1))),
          )
          expect(left).toHaveLength(Math.min(earlier + 1, count))
        }
      }
    }
  }
}, 120_000)
