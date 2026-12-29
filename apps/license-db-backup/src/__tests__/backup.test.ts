// Intent (HOO-450's approved part nightly-backup): each night the license service's D1 database is exported as a schema
// file and a data file, a copy is kept only when restoring both gives the live database's schema and, in every table,
// its row count, unmoved while it was exported. It is encrypted for a key the job does not hold. The export holds account
// emails and secret hashes, so it stays private and out of the log, only a checked copy reaches the share that is
// uploaded, and a missing or old copy is noticed.
//
// The script runs as the CronJob runs it, against a stand-in for Cloudflare's D1 API. The export files are what
// `wrangler d1 export --local` wrote (--no-data, --no-schema, and neither) from a D1 database built with the license
// service's own migrations and holding made-up records.
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const http = require("node:http")
const crypto = require("node:crypto")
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

// The job holds the public half only. Made for each run of the tests, so no private key is committed.
const keys = crypto.generateKeyPairSync("rsa", {
  modulusLength: 4096,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
})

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
  // The connection drops before the whole file has arrived.
  downloadCutShort?: boolean
  // Answers the first export request with the finished file, so a check of many cases does not wait between polls.
  atOnce?: boolean
  // Runs on the live database once the data file has been asked for.
  duringExport?: string
  // The answer Cloudflare gives a request it refuses.
  refusal?: { status: number; errors: Array<{ code: number; message: string }> }
}

let server: any
let live: any
let cloudflare: Cloudflare
let requests: Array<{ url: string; authorization?: string; body?: any }>
let backups: string
let temporary: string
let heldDuringDownload: string[]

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
        heldDuringDownload.push(...fs.readdirSync(backups))
        if (cloudflare.downloadCutShort) {
          response.writeHead(200, { "content-length": "1000000" })
          response.write("PRAGMA", () => response.destroy())
          return
        }
        response.statusCode = cloudflare.downloadStatus ?? 200
        response.end(
          request.url.includes("/schema") ? cloudflare.schema : cloudflare.data,
        )
        return
      }
      if (cloudflare.refusal) {
        response.statusCode = cloudflare.refusal.status
        response.end(
          JSON.stringify({ success: false, errors: cloudflare.refusal.errors }),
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "license-db-backup-"))
  backups = path.join(root, "license-db")
  temporary = path.join(root, "tmp")
  fs.mkdirSync(temporary)
  fs.writeFileSync(path.join(root, "public.pem"), keys.publicKey)
  fs.writeFileSync(path.join(root, "private.pem"), keys.privateKey)
  heldDuringDownload = []
})

afterEach(async () => {
  live.close()
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(path.dirname(backups), { recursive: true, force: true })
})

// `at` is the time the script reads as now.
const run = (
  env: Record<string, string> = {},
  args: string[] = [],
  at?: string,
) =>
  new Promise<{ status: number; output: string }>((resolve) => {
    let output = ""
    const clock = at
      ? ["--import", `data:text/javascript,Date.now=()=>${Date.parse(at)}`]
      : []
    const child = spawn(process.execPath, [...clock, script, ...args], {
      env: {
        TMPDIR: temporary,
        CLOUDFLARE_API_BASE: `http://127.0.0.1:${server.address().port}`,
        CLOUDFLARE_API_TOKEN: TOKEN,
        CLOUDFLARE_ACCOUNT_ID: "account",
        D1_DATABASE_ID: "database",
        BACKUP_DIR: backups,
        PUBLIC_KEY_FILE: path.join(path.dirname(backups), "public.pem"),
        ...env,
      },
    })
    child.stdout.on("data", (chunk: Buffer) => (output += chunk))
    child.stderr.on("data", (chunk: Buffer) => (output += chunk))
    child.on("close", (status: number) => resolve({ status, output }))
  })

const kept = (): string[] => fs.readdirSync(backups).sort()

// Opens a kept copy the way a restore does.
const decrypted = async (stamp: string) => {
  const target = path.join(path.dirname(backups), `opened-${stamp}`)
  const { status, output } = await run(
    {
      PRIVATE_KEY_FILE: path.join(path.dirname(backups), "private.pem"),
      BACKUP_DIR: "",
    },
    ["decrypt", path.join(backups, stamp), target],
  )
  expect(output).toContain("Decrypted")
  expect(status).toBe(0)
  return {
    schema: fs.readFileSync(path.join(target, "schema.sql"), "utf8"),
    data: fs.readFileSync(path.join(target, "data.sql"), "utf8"),
  }
}

const FILES = ["SHA256SUMS", "data.sql.enc", "schema.sql.enc"]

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
  // The share gets nothing until the export is checked, and the unchecked files are not left behind.
  expect(heldDuringDownload).toEqual([])
  expect(fs.readdirSync(temporary)).toEqual([])
  const [stamp, ...others] = kept()
  expect(others).toEqual([])
  expect(stamp).toMatch(/^\d{8}T\d{6}Z$/)
  const folder = path.join(backups, stamp)
  expect(fs.readdirSync(folder).sort()).toEqual(FILES)
  for (const name of FILES) {
    const bytes = fs.readFileSync(path.join(folder, name), "latin1")
    for (const clear of ["CREATE TABLE", "INSERT INTO", "@example.com"]) {
      expect(bytes).not.toContain(clear)
    }
  }
  expect(await decrypted(stamp)).toEqual({ schema, data })
  expect(fs.statSync(backups).mode & 0o777).toBe(0o700)
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700)
  expect(fs.statSync(path.join(folder, "data.sql.enc")).mode & 0o777).toBe(
    0o600,
  )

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

test("A night when a row count moves during the export keeps no copy and leaves the last one.", async () => {
  fs.mkdirSync(path.join(backups, "20261227T080000Z"), { recursive: true })
  cloudflare.duringExport =
    "INSERT INTO mail_counts (address, hour_start, count) VALUES ('192.0.2.7', 1798200000, 1)"

  const { status, output } = await run({ RETENTION_COUNT: "1" })

  expect(output).toContain(
    "FAIL mail_counts: 0 restored, 0 live before, 1 after",
  )
  expect(status).toBe(1)
  expect(kept()).toEqual(["20261227T080000Z"])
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
    says: "data.sql does not restore: SQLite error 787 (constraint failed)",
  },
  {
    name: "one file holding schema and data, which writes controllers before accounts",
    change: { schema: fixture("full.sql"), data: "" },
    says: "schema.sql does not restore: SQLite error 1 (SQL logic error)",
  },
  {
    name: "a data file cut off inside a value",
    change: { data: data.slice(0, data.indexOf("owner@example.com") + 8) },
    says: "data.sql does not restore: SQLite error 1 (SQL logic error)",
  },
  {
    name: "an export Cloudflare reports as failed",
    change: { exportError: "near owner@example.com: D1 DB is overloaded." },
    says: "D1 reported that the export failed",
  },
  {
    name: "a request Cloudflare refuses, quoting a row in its answer",
    change: {
      refusal: {
        status: 400,
        errors: [{ code: 7500, message: "bad value owner@example.com" }],
      },
    },
    says: "D1 query answered HTTP 400, error codes 7500",
  },
  {
    name: "a schema file that lost its last index",
    change: { schema: withoutLines(schema, "mail_counts_hour") },
    says: "does not match the live database: index mail_counts_hour",
  },
  {
    name: "a schema file that lost the condition of a unique index",
    change: { schema: schema.replace(" WHERE state_hash IS NOT NULL", "") },
    says: "does not match the live database: index calendar_signins_state",
  },
  {
    name: "a download that is refused",
    change: { downloadStatus: 403 },
    says: "The export download answered HTTP 403",
  },
  {
    name: "a download that drops part way",
    change: { downloadCutShort: true },
    says: "The export download failed",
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
  expect(fs.readdirSync(path.join(backups, newest)).sort()).toEqual(FILES)
  expect(byHand).toBe("kept-by-hand")
  expect(kept()).toHaveLength(3)
})

// Rule: a copy is kept only when its files restore to the live row count of every table. Every data file that differs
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

test("No schema file cut off at a line boundary is kept.", async () => {
  const lines = schema.split("\n")
  cloudflare.atOnce = true

  const wrong: number[] = []
  for (let length = 0; length < lines.length; length++) {
    cloudflare.schema = lines.slice(0, length).join("\n")

    const { status } = await run()

    if (status !== 1 || kept().length !== 0) {
      wrong.push(length)
      fs.rmSync(backups, { recursive: true, force: true })
    }
  }

  expect(wrong).toEqual([])
}, 120_000)

// The schedule of the export CronJob, which the check judges copies against.
const [, minute, hour] = fs
  .readFileSync(path.join(path.dirname(script), "backup-cronjob.yaml"), "utf8")
  .match(/schedule: "(\d+) (\d+) \* \* \*"/)
const scheduled = (day: string) =>
  `${day.replaceAll("-", "")}T${hour.padStart(2, "0")}${minute.padStart(2, "0")}00Z`
const TUESDAY = scheduled("2026-12-29")
const MONDAY = scheduled("2026-12-28")
const BY_HAND_MONDAY_EVENING = "20261228T200000Z"

// A copy the job itself kept, renamed to each night wanted.
const keepNights = async (stamps: string[]) => {
  await run()
  const [made] = kept()
  const folders = stamps.map((stamp) => path.join(backups, stamp))
  for (const folder of folders) {
    fs.cpSync(path.join(backups, made), folder, { recursive: true })
  }
  fs.rmSync(path.join(backups, made), { recursive: true })
  requests = []
  return folders
}

test.each([
  { now: "2026-12-29T10:30:00Z", nights: [MONDAY, TUESDAY] },
  // Tuesday's run may still be going, so Monday's copy is the one due.
  { now: "2026-12-29T09:30:00Z", nights: [MONDAY] },
  { now: "2026-12-29T00:30:00Z", nights: [MONDAY] },
])(
  "The check passes at $now with the copy due then, using neither Cloudflare, a token nor a key.",
  async ({ now, nights }) => {
    await keepNights(nights)

    const { status, output } = await run(
      {
        CLOUDFLARE_API_TOKEN: "",
        CLOUDFLARE_ACCOUNT_ID: "",
        D1_DATABASE_ID: "",
        PUBLIC_KEY_FILE: "",
      },
      ["check"],
      now,
    )

    expect(output).toContain("is there and unchanged.")
    expect(status).toBe(0)
    expect(requests).toEqual([])
    expectPrivate(output)
  },
)

const file = (folder: string, name: string) => path.join(folder, name)

test.each([
  {
    name: "no copy at all",
    nights: [],
    damage: () => {},
    says: "The share holds no copy",
  },
  {
    name: "the due copy missing, with one taken by hand the evening before still under a day old",
    nights: [BY_HAND_MONDAY_EVENING, TUESDAY],
    damage: (folder: string) => fs.rmSync(folder, { recursive: true }),
    says: "is not dated between the run due 2026-12-29T08:00:00.000Z and now",
  },
  {
    name: "a copy dated in the future beside last night's",
    nights: [TUESDAY, scheduled("2026-12-30")],
    damage: () => {},
    says: "is not dated between the run due",
  },
  {
    name: "a copy whose name is no date beside last night's",
    nights: [TUESDAY, "99999999T999999Z"],
    damage: () => {},
    says: "is not dated between the run due",
  },
  {
    name: "a copy dated 31 November, which reads as 1 December",
    nights: [scheduled("2026-11-31")],
    now: "2026-12-01T10:30:00Z",
    damage: () => {},
    says: "is not dated between the run due",
  },
  {
    name: "a newest copy that lost its data file",
    nights: [MONDAY, TUESDAY],
    damage: (folder: string) => fs.rmSync(file(folder, "data.sql.enc")),
    says: "ENOENT",
  },
  {
    name: "a newest copy that lost its checksums",
    nights: [TUESDAY],
    damage: (folder: string) => fs.rmSync(file(folder, "SHA256SUMS")),
    says: "ENOENT",
  },
  {
    name: "an emptied data file",
    nights: [TUESDAY],
    damage: (folder: string) =>
      fs.writeFileSync(file(folder, "data.sql.enc"), ""),
    says: "do not match its SHA256SUMS",
  },
  {
    name: "a cut off schema file",
    nights: [TUESDAY],
    damage: (folder: string) =>
      fs.truncateSync(file(folder, "schema.sql.enc"), 600),
    says: "do not match its SHA256SUMS",
  },
])("The check fails on $name.", async ({ nights, now, damage, says }) => {
  fs.mkdirSync(backups)
  const folders = nights.length > 0 ? await keepNights(nights) : []
  if (folders.length > 0) {
    damage(folders[folders.length - 1])
  }

  const { status, output } = await run(
    {},
    ["check"],
    now ?? "2026-12-29T10:30:00Z",
  )

  expect(output).toContain("License database copy check failed: ")
  expect(output).toContain(says)
  expect(status).toBe(1)
  expectPrivate(output)
})

// Intent (the review's answered question, "check Backblaze directly"): a warning when the nightly copy is missing only
// from Backblaze. The stand-in answers as the B2 native API's v4 documentation shows.
const B2_KEY = "application-key-that-must-not-be-printed"
// The folder the NAS sync task uploads into, from its definition.
const nasVars = (name: string) =>
  fs.readFileSync(
    path.resolve(
      path.dirname(script),
      "../../../apps/truenas/src/deploy/vars",
      `${name}.yml`,
    ),
    "utf8",
  )
const PREFIX = `${/path: \/mnt\/tank\/backups\/license-db\n\s+folder: (\S+)/.exec(nasVars("cloudsync"))![1]}/`

const BUCKET = /folder: license-db\n(?:\s+#.*\n)*\s+bucket: (\S+)/.exec(
  nasVars("cloudsync"),
)![1]

type Bucket = {
  name?: string
  // Names under the prefix, as the cloud sync uploads them.
  files: string[]
  capabilities?: string[]
  namePrefix?: string | null
  refuses?: boolean
}

const offsite = async (bucket: Bucket, at = "2026-12-29T16:45:00Z") => {
  const b2 = http.createServer((request: any, response: any) => {
    const url = new URL(request.url, "http://b2")
    response.setHeader("content-type", "application/json")
    if (bucket.refuses) {
      response.statusCode = 401
      response.end(
        JSON.stringify({ code: "bad_auth_token", message: `not ${B2_KEY}` }),
      )
    } else if (url.pathname === "/b2api/v4/b2_authorize_account") {
      response.end(
        JSON.stringify({
          authorizationToken: "session",
          apiInfo: {
            storageApi: {
              apiUrl: `http://127.0.0.1:${b2.address().port}`,
              allowed: {
                buckets: [{ id: "bucket", name: bucket.name ?? BUCKET }],
                capabilities: bucket.capabilities ?? ["listFiles", "readFiles"],
                namePrefix:
                  bucket.namePrefix === undefined ? PREFIX : bucket.namePrefix,
              },
            },
          },
        }),
      )
    } else {
      response.end(
        JSON.stringify({
          files: bucket.files
            .map((name) => `${PREFIX}${name}`)
            .filter((name) =>
              name.startsWith(url.searchParams.get("prefix") ?? ""),
            )
            .map((fileName) => ({ fileName, contentLength: 512 })),
          nextFileName: null,
        }),
      )
    }
  })
  await new Promise<void>((resolve) => b2.listen(0, "127.0.0.1", resolve))
  const result = await run(
    {
      BACKUP_DIR: "",
      CLOUDFLARE_API_TOKEN: "",
      B2_API_BASE: `http://127.0.0.1:${b2.address().port}`,
      B2_KEY_ID: "key-id",
      B2_APPLICATION_KEY: B2_KEY,
    },
    ["offsite"],
    at,
  )
  await new Promise((resolve) => b2.close(resolve))
  expect(result.output).not.toContain(B2_KEY)
  return result
}

const copyOf = (stamp: string, names = FILES) =>
  names.map((name) => `${stamp}/${name}`)

test.each([
  { at: "2026-12-29T16:45:00Z", files: copyOf(TUESDAY) },
  // The sync may still be running, so Monday's copy is the one due.
  { at: "2026-12-29T15:45:00Z", files: copyOf(MONDAY) },
])(
  "The Backblaze check passes at $at with the copy due then.",
  async ({ at, files }) => {
    const { status, output } = await offsite({ files }, at)

    expect(output).toContain("is in Backblaze.")
    expect(status).toBe(0)
  },
)

test.each([
  {
    name: "an empty bucket",
    bucket: { files: [] },
    says: "Backblaze holds no copy",
  },
  {
    name: "only the night before's copy",
    bucket: { files: copyOf(MONDAY) },
    says: "is not dated between the run due 2026-12-29T08:00:00.000Z and now",
  },
  {
    name: "a newest copy without its data file",
    bucket: {
      files: [
        ...copyOf(MONDAY),
        ...copyOf(TUESDAY, ["SHA256SUMS", "schema.sql.enc"]),
      ],
    },
    says: "Backblaze lacks data.sql.enc of",
  },
  {
    name: "a key that can write",
    bucket: {
      files: copyOf(TUESDAY),
      capabilities: ["listFiles", "writeFiles"],
    },
    says: "not the one this check needs",
  },
  {
    name: "a key for the whole bucket",
    bucket: { files: copyOf(TUESDAY), namePrefix: null },
    says: "not the one this check needs",
  },
  {
    name: "a key for another bucket",
    bucket: { files: copyOf(TUESDAY), name: "another-bucket" },
    says: "not the one this check needs",
  },
  {
    name: "a key for a same-named folder elsewhere",
    bucket: { files: copyOf(TUESDAY), namePrefix: `other/${PREFIX}` },
    says: "not the one this check needs",
  },
  {
    name: "a key Backblaze refuses",
    bucket: { files: [], refuses: true },
    says: "Backblaze sign-in answered HTTP 401, bad_auth_token",
  },
])("The Backblaze check fails on $name.", async ({ bucket, says }) => {
  const { status, output } = await offsite(bucket)

  expect(output).toContain("License database Backblaze check failed: ")
  expect(output).toContain(says)
  expect(status).toBe(1)
})

test("A copy whose encrypted file was altered does not open.", async () => {
  const [folder] = await keepNights([TUESDAY])
  const sealed = fs.readFileSync(file(folder, "data.sql.enc"))
  sealed[sealed.length - 20] ^= 1
  fs.writeFileSync(file(folder, "data.sql.enc"), sealed)
  const target = path.join(path.dirname(backups), "opened")

  const { status, output } = await run(
    { PRIVATE_KEY_FILE: path.join(path.dirname(backups), "private.pem") },
    ["decrypt", folder, target],
  )

  expect(output).toContain("License database decryption failed: ")
  expect(status).toBe(1)
  expectPrivate(output)
  expect(fs.existsSync(path.join(target, "data.sql"))).toBe(false)
})

test("A run without a usable public key fails before it asks Cloudflare for anything.", async () => {
  const { status } = await run({
    PUBLIC_KEY_FILE: path.join(path.dirname(backups), "missing.pem"),
  })

  expect(status).toBe(1)
  expect(requests).toEqual([])
})

// Intent (the captain's choice, a separate backup folder): the jobs use the
// folder the NAS deploy makes and no other.
test("The jobs mount the folder the NAS deploy makes.", () => {
  const dataset = /truenas_license_backup_dataset: (\S+)/.exec(
    nasVars("license-backup"),
  )![1]
  const manifest = fs.readFileSync(
    path.join(path.dirname(script), "backup-cronjob.yaml"),
    "utf8",
  )

  expect(
    [...manifest.matchAll(/^\s+path: (\/mnt\S*)$/gm)].map((found) => found[1]),
  ).toEqual([`/mnt/${dataset}`, `/mnt/${dataset}`])
})
