import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/**
 * The ids of every network and port profile the tool created, which is what
 * remove may delete. It is kept here because the controller drops a field made up
 * to mark them. An id is one object on one controller, so each run adds to the
 * list and one controller's apply cannot replace another's proof.
 */
interface Made {
  networks: string[]
  profiles: string[]
}

const MADE_FILE = join(
  homedir(),
  ".local/state/home-ops/unifi-storage-made.json",
)

const isIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string")

const readMade = (file: string): Made => {
  if (!existsSync(file)) {
    return { networks: [], profiles: [] }
  }
  const made = JSON.parse(readFileSync(file, "utf8")) as Partial<Made> | null
  if (!isIds(made?.networks) || !isIds(made?.profiles)) {
    throw new Error(
      `${file} is not a record this tool wrote. Move it aside before another run.`,
    )
  }
  return { networks: made.networks, profiles: made.profiles }
}

/** Replaces the file in one step, so a stopped run cannot leave half a record. */
const writeMade = (file: string, made: Made): void => {
  mkdirSync(dirname(file), { recursive: true })
  const next = `${file}.tmp`
  writeFileSync(next, `${JSON.stringify(made, null, 2)}\n`)
  renameSync(next, file)
}

/** An object with no id is never ours: a missing id must not match anything. */
const wasMade = (ids: string[], id: string | undefined): boolean =>
  Boolean(id) && ids.includes(id as string)

export type { Made }
export { MADE_FILE, readMade, wasMade, writeMade }
