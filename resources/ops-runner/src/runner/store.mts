import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Refusal } from "./protocol.mts"

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE jobs (id TEXT PRIMARY KEY, requester TEXT NOT NULL, job TEXT NOT NULL,
  state TEXT NOT NULL, reason TEXT, grant_id TEXT, result TEXT) STRICT;
CREATE TABLE approvers (device TEXT NOT NULL, generation INTEGER NOT NULL,
  public_key TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device, generation)) STRICT;
CREATE TABLE grants (id TEXT PRIMARY KEY, body TEXT NOT NULL, signature TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE TABLE audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
  requester TEXT NOT NULL, job TEXT, recipe_digest TEXT, mode TEXT, grant_id TEXT,
  event TEXT NOT NULL, reason TEXT) STRICT;
INSERT INTO meta VALUES ('sequence', '0'), ('lastTime', '0');
`

const files = (state: string) => ({
  database: path.join(state, "policy.db"),
  // The write count, kept outside the database: a database restored from an
  // older copy is behind it, and is refused.
  anchor: path.join(state, "sequence"),
})

const writeDurably = (file: string, text: string) => {
  writeFileSync(`${file}.next`, text, { mode: 0o600 })
  const written = openSync(`${file}.next`, "r")
  fsyncSync(written)
  closeSync(written)
  renameSync(`${file}.next`, file)
  const directory = openSync(path.dirname(file), "r")
  fsyncSync(directory)
  closeSync(directory)
}

export class Store {
  readonly db: DatabaseSync
  readonly anchor: string

  private constructor(state: string) {
    this.anchor = files(state).anchor
    this.db = new DatabaseSync(files(state).database, { timeout: 5000 })
    this.db.exec("PRAGMA synchronous = EXTRA")
  }

  // Only the administrator's `init` may create a store: a service that made an
  // empty one after a loss would forget revocations and spent challenges.
  static create(state: string) {
    const { database, anchor } = files(state)
    if (existsSync(database) || existsSync(anchor))
      throw new Error("a policy store already exists")
    writeDurably(anchor, "0")
    const store = new Store(state)
    store.db.exec(SCHEMA)
    store.db.close()
  }

  static open(state: string): Store {
    const { database, anchor } = files(state)
    if (!existsSync(database) || !existsSync(anchor))
      throw new Refusal("policy-unavailable")
    return new Store(state)
  }

  get(key: string): string | undefined {
    return this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
      ?.value as string | undefined
  }

  set(key: string, value: string) {
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(key, value)
  }

  // The one lock that orders revocation, enrollment, admission and each fetch.
  // `work` is synchronous on purpose: nothing may run between its checks and
  // the commit. A Refusal it returns (not throws) is committed with the rest.
  transaction<T>(work: (now: number) => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const sequence = Number(this.get("sequence"))
      const anchored = Number(readFileSync(this.anchor, "utf8"))
      if (!Number.isSafeInteger(anchored) || !(sequence >= anchored))
        throw new Refusal("policy-unavailable")
      const now = Date.now()
      // A clock set back would revive expired challenges and grants.
      if (now < Number(this.get("lastTime")) - 5000)
        throw new Refusal("policy-unavailable")
      const result = work(now)
      this.set("lastTime", String(Math.max(now, Number(this.get("lastTime")))))
      this.set("sequence", String(sequence + 1))
      this.db.exec("COMMIT")
      this.anchorSequence()
      return result
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK")
      throw error
    }
  }

  // Written after the commit, so a crash between the two leaves the anchor
  // behind the database, never ahead of it, which would refuse the store for
  // good. Under the lock again, so a slower writer cannot lower it.
  private anchorSequence() {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      writeDurably(this.anchor, this.get("sequence")!)
    } finally {
      this.db.exec("COMMIT")
    }
  }

  close() {
    this.db.close()
  }
}
