import { readFileSync, rmSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

// Kills the service just before or just after its next commit, once, when a
// test asks for it.
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql: string) {
  let point = ""
  try {
    if (sql === "COMMIT") point = readFileSync(process.env.CRASH_FILE!, "utf8")
  } catch {}
  if (point) rmSync(process.env.CRASH_FILE!)
  if (point === "before-commit") process.kill(process.pid, "SIGKILL")
  exec.call(this, sql)
  if (point === "after-commit") process.kill(process.pid, "SIGKILL")
}

const now = Date.now
Date.now = () => {
  try {
    return now() + Number(readFileSync(process.env.CLOCK_OFFSET_FILE!, "utf8"))
  } catch {
    return now()
  }
}
